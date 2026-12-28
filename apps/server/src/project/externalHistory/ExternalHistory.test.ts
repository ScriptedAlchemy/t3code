import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExternalHistorySettings } from "@t3tools/contracts/externalHistory";
import {
  withProviderPreparationSelection,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  ProviderNativeHistoryError,
  type ProviderNativeHistory,
  type ProviderNativeHistoryThread,
} from "@t3tools/provider-core/server/nativeHistory";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Stream from "effect/Stream";

import {
  makeProviderThread,
  makeThread,
  providerThreadUpdatedEvent,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { FeatureRuntime } from "../../plugins/FeatureRuntime.ts";
import { makePluginFixture } from "./historyFixture.ts";
import * as ExternalHistory from "./ExternalHistory.ts";

const thread: ProviderNativeHistoryThread = {
  nativeThreadId: "outside-t3",
  cwd: "/source-project",
  title: "Native conversation",
  preview: "Searchable evidence",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  source: "cli",
  originator: "codex_cli_rs",
  ephemeral: false,
};
const item = {
  nativeThreadId: thread.nativeThreadId,
  nativeTurnId: "turn",
  nativeItemId: "item",
  kind: "commandExecution",
  role: "tool",
  status: "completed",
  createdAt: null,
  digest: "a".repeat(64),
  readCursor: "source-cursor",
  text: "needle",
  textOffset: 100,
  totalChars: 200,
  truncated: true,
  match: { start: 100, end: 106 },
} as const;

const makeFixture = Effect.fn("ExternalHistory.test.fixture")(function* (
  findOwnedNativeThreadIds: ProjectionStore.ProjectionStoreV2["Service"]["findOwnedNativeThreadIds"] = () =>
    Effect.succeed(new Set<string>()),
) {
  const plugin = yield* makePluginFixture;
  const calls = {
    list: [] as Array<Parameters<ProviderNativeHistory["list"]>[0]>,
    items: [] as Array<Parameters<ProviderNativeHistory["items"]>[0]>,
    read: [] as Array<Parameters<ProviderNativeHistory["readSource"]>[0]>,
  };
  const native: ProviderNativeHistory = {
    list: (input) =>
      Effect.sync(() => {
        calls.list.push(input);
        return { threads: input.archived ? [] : [thread], nextCursor: null };
      }),
    items: (input) =>
      Effect.sync(() => {
        calls.items.push(input);
        return input.cursor === undefined
          ? { thread, items: [], examinedItems: 20, nextCursor: "next-items" }
          : { thread, items: [item], examinedItems: 1, nextCursor: null };
      }),
    readSource: (input) =>
      Effect.sync(() => {
        calls.read.push(input);
        return {
          thread,
          item: { ...item, text: "exact evidence", textOffset: input.textOffset ?? 0 },
          nextTextOffset: null,
        };
      }),
  };
  const unused = () => Effect.die("This reader must not run a provider session or generation.");
  const instance: ProviderInstance = {
    instanceId: ProviderInstanceId.make("codex"),
    driverKind: ProviderDriverKind.make("codex"),
    continuationIdentity: {
      driverKind: ProviderDriverKind.make("codex"),
      continuationKey: "codex:home:/shared",
    },
    displayName: "Shared Codex",
    enabled: true,
    nativeHistory: native,
    snapshot: {
      resolveMaintenance: unused,
      getSnapshot: unused(),
      refresh: unused(),
      streamChanges: Stream.empty,
      applyUsageLimits: unused,
    },
    orchestrationAdapter: {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: unused,
      planSelectionTransition: unused,
      openSession: unused,
    },
    textGeneration: {
      supportedOperations: [],
      generateCommitMessage: unused,
      generatePrContent: unused,
      generateBranchName: unused,
      generateThreadTitle: unused,
      generateReviewGuide: unused,
      generateTranscriptionPostProcessing: unused,
      generateModelEvaluation: unused,
    },
  };
  const state = {
    instances: [instance] as Array<ProviderInstance>,
    settings: { enabled: true } as ExternalHistorySettings,
    registryReads: 0,
    discovering: Effect.void as Effect.Effect<void>,
    installed: true,
    pluginQuery: undefined as
      | Parameters<NonNullable<FeatureRuntime["Service"]["bindHistory"]>>[0]
      | undefined,
    providerInstances: DEFAULT_SERVER_SETTINGS.providerInstances,
  };
  const settingsChanges = yield* PubSub.unbounded<ServerSettingsValue>();
  const fs = yield* FileSystem.FileSystem;
  const enumerations: string[] = [];
  const countingFs = FileSystem.make({
    ...fs,
    readDirectory: (path) => {
      enumerations.push(path);
      return fs.readDirectory(path);
    },
  });
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-history-home-" });
  const service = yield* ExternalHistory.ExternalHistory.pipe(
    Effect.provide(
      ExternalHistory.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(FeatureRuntime)({
              catalog: [],
              tools: [],
              historySearch: () => (state.installed ? plugin : undefined),
              bindHistory: (query) => {
                state.pluginQuery = query;
              },
            }),
            Layer.succeed(HostProcess.HomeDirectory, home),
            Layer.succeed(HostProcess.Environment, { HOME: home }),
            ServerConfig.layerTest("/operational-project", { prefix: "t3-external-config-" }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS,
                externalHistory: state.settings,
                providerInstances: state.providerInstances,
              })),
              subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({ findOwnedNativeThreadIds }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.suspend(() => {
                state.registryReads++;
                return Effect.as(state.discovering, state.instances);
              }),
            }),
          ).pipe(Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, countingFs))),
        ),
      ),
    ),
  );
  const optOut = Effect.suspend(() => {
    state.settings = { enabled: false };
    return PubSub.publish(settingsChanges, {
      ...DEFAULT_SERVER_SETTINGS,
      externalHistory: state.settings,
    });
  });
  return { service, state, calls, instance, native, home, enumerations, optOut };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("external history service", (it) => {
  it.effect(
    "discovers default and disabled profiles with no paths, excludes T3 homes, and keeps page requests out of discovery",
    () =>
      Effect.gen(function* () {
        const { service, state, home, enumerations } = yield* makeFixture();
        const fs = yield* FileSystem.FileSystem;
        const claude = `${home}/.claude`;
        const pi = `${home}/.pi/agent/sessions`;
        const managed = `${home}/.t3/userdata/providers/inference/claude`;
        const inactiveHome = `${home}/inactive`;
        for (const root of [claude, managed, inactiveHome]) {
          yield* fs.makeDirectory(`${root}/projects/p`, { recursive: true });
          yield* fs.writeFileString(
            `${root}/projects/p/session.jsonl`,
            JSON.stringify({ type: "user", uuid: "claude", message: { content: "needle" } }) + "\n",
          );
        }
        yield* fs.makeDirectory(`${pi}/p`, { recursive: true });
        yield* fs.writeFileString(
          `${pi}/p/pi.jsonl`,
          JSON.stringify({
            type: "message",
            id: "pi",
            message: { role: "user", content: "needle" },
          }) + "\n",
        );
        yield* fs.makeDirectory(`${home}/Downloads`, { recursive: true });
        state.providerInstances = {
          ...state.providerInstances,
          [ProviderInstanceId.make("inactive-claude")]: withProviderPreparationSelection(
            { driver: ProviderDriverKind.make("claudeAgent"), config: { homePath: inactiveHome } },
            "missing/plugin",
          ),
          [ProviderInstanceId.make("disabled-claude")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
            config: { homePath: claude },
          },
          [ProviderInstanceId.make("invalid-claude")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
            config: { homePath: 17 },
          },
          [ProviderInstanceId.make("opencode-downloads")]: {
            driver: ProviderDriverKind.make("opencode"),
            environment: [
              { name: "OPENCODE_DATA_DIR", value: `${home}/Downloads`, sensitive: false },
            ],
          },
          [ProviderInstanceId.make("opencode-inference")]: {
            driver: ProviderDriverKind.make("opencode"),
            environment: [{ name: "OPENCODE_DATA_DIR", value: managed, sensitive: false }],
          },
          [ProviderInstanceId.make("managed-claude")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: { homePath: managed },
          },
        };
        const catalog = yield* service.query({ operation: "sources", catalogVersion: 2 });
        if (catalog.operation !== "sources") return yield* Effect.die("wrong response");
        expect(catalog.sources.map((source) => source.provider).toSorted()).toEqual([
          "claudeAgent",
          "codex",
          "pi",
        ]);
        expect(
          catalog.unsupported.find((source) => source.provider === "cursor")?.reason,
        ).toContain("readable format");
        const legacy = yield* service.query({ operation: "sources" });
        expect(
          legacy.operation === "sources" && legacy.sources.map((source) => source.kind),
        ).toEqual(["codex"]);
        const source = catalog.sources.find((source) => source.provider === "claudeAgent")!;
        const page = yield* service.query({
          operation: "search",
          sourceId: source.id,
          query: "needle",
        });
        if (page.operation !== "search") return yield* Effect.die("wrong response");
        const count = enumerations.length;
        yield* service.query({ operation: "search", sourceId: source.id, query: "other" });
        yield* service.query({ operation: "read", ref: page.matches[0]!.ref });
        expect(enumerations).toHaveLength(count);
        expect(
          enumerations.some(
            (path) => path.includes("Downloads") || path.includes("providers/inference"),
          ),
        ).toBe(false);
      }),
  );

  it.effect(
    "keeps unrelated Claude hits but hides marked and possibly owned sessions across homes",
    () =>
      Effect.gen(function* () {
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        const { service, state, home } = yield* makeFixture(projection.findOwnedNativeThreadIds);
        const fs = yield* FileSystem.FileSystem;
        const now = yield* DateTime.now;
        const claude = ProviderDriverKind.make("claudeAgent");
        const shared = `${home}/.claude`;
        const separate = `${home}/other`;
        state.providerInstances = {
          [ProviderInstanceId.make("work")]: { driver: claude, config: { homePath: shared } },
          [ProviderInstanceId.make("personal")]: { driver: claude, config: { homePath: separate } },
        };
        const codex = ProviderDriverKind.make("codex");
        for (const [nativeId, driver, instance] of [
          ["collision", codex, "codex"],
          ["owned", claude, "work"],
          ["owned", codex, "codex"],
        ] as const) {
          const providerInstanceId = ProviderInstanceId.make(instance);
          const threadId = ThreadId.make(`thread:${driver}:${nativeId}`);
          yield* projection.apply(
            threadCreatedEvent(
              `create:${threadId}`,
              makeThread(threadId, now, {
                providerInstanceId,
                modelSelection: { instanceId: providerInstanceId, model: "fixture" },
              }),
            ),
          );
          yield* projection.apply(
            providerThreadUpdatedEvent(
              `register:${threadId}`,
              makeProviderThread(threadId, ProviderThreadId.make(`provider:${threadId}`), now, {
                driver,
                providerInstanceId,
                nativeThreadRef: { driver, nativeId, strength: "strong" },
              }),
            ),
          );
        }
        for (const root of [shared, separate]) {
          yield* fs.makeDirectory(`${root}/projects/p`, { recursive: true });
          for (const session of ["owned", "marked", "collision", "outside"])
            yield* fs.writeFileString(
              `${root}/projects/p/${session}.jsonl`,
              JSON.stringify({
                type: "user",
                uuid: session,
                sessionId: session,
                entrypoint: session === "marked" ? "t3-code" : undefined,
                message: { content: "needle" },
              }) + "\n",
            );
        }
        const catalog = yield* service.query({ operation: "sources", catalogVersion: 2 });
        if (catalog.operation !== "sources") return yield* Effect.die("wrong response");
        const sources = catalog.sources.filter((source) => source.provider === claude);
        expect(sources).toHaveLength(2);
        for (const source of sources) {
          const result = yield* service.query({
            operation: "search",
            sourceId: source.id,
            query: "needle",
          });
          if (result.operation !== "search") return yield* Effect.die("wrong response");
          expect(result.matches.map((match) => match.ref.threadId).toSorted()).toEqual([
            "p/collision.jsonl",
            "p/outside.jsonl",
          ]);
        }
      }).pipe(
        Effect.provide(ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
      ),
  );

  it.effect("refuses discovery and access without an active plugin even when enabled", () =>
    Effect.gen(function* () {
      const { service, state } = yield* makeFixture();
      state.installed = false;
      expect(yield* service.query({ operation: "sources" })).toMatchObject({
        enabled: false,
        sources: [],
      });
      const failure = yield* service
        .query({ operation: "search", sourceId: "unknown", query: "needle" })
        .pipe(Effect.flip);
      expect(failure.reason).toBe("disabled");
      expect(state.registryReads).toBe(0);
    }),
  );

  it.effect("gives the plugin sources without paths, and failures without their cause", () =>
    Effect.gen(function* () {
      const { state, home } = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      for (const root of [`${home}/.claude`, `${home}/work`])
        yield* fs.makeDirectory(`${root}/projects/p`, { recursive: true });
      state.providerInstances = {
        [ProviderInstanceId.make("work")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { homePath: `${home}/work` },
        },
      };
      const query = state.pluginQuery!;
      const catalog = yield* query({ operation: "sources", catalogVersion: 2 });
      if (catalog.operation !== "sources") return yield* Effect.die("wrong response");
      expect(catalog.sources.map(({ label }) => label)).toEqual([
        "Shared Codex",
        "Claude Code",
        "Claude Code 2",
      ]);
      expect(JSON.stringify(catalog)).not.toContain(home);
      state.settings = { enabled: false };
      expect(
        yield* query({ operation: "search", sourceId: catalog.sources[0]!.id, query: "x" }).pipe(
          Effect.flip,
        ),
      ).toEqual({ reason: "disabled" });
    }),
  );

  it.effect("checks the environment opt-in before touching providers and on every read", () =>
    Effect.gen(function* () {
      const { service, state, calls } = yield* makeFixture();
      state.settings = { enabled: false };
      expect(yield* service.query({ operation: "sources" })).toMatchObject({
        operation: "sources",
        enabled: false,
        sources: [],
      });
      expect(state.registryReads).toBe(0);
      const error = yield* service
        .query({ operation: "search", sourceId: "unknown", query: "needle" })
        .pipe(Effect.flip);
      expect(error.reason).toBe("disabled");
      expect(calls.list).toEqual([]);
      state.settings = { enabled: true };
      const sources = yield* service.query({ operation: "sources" });
      if (sources.operation !== "sources") return yield* Effect.die("wrong response");
      state.settings = { enabled: false };
      const disabledRead = yield* service
        .query({
          operation: "read",
          ref: {
            sourceId: sources.sources[0]!.id,
            threadId: "outside-t3",
            readCursor: "source-cursor",
            digest: item.digest,
          },
        })
        .pipe(Effect.flip);
      expect(disabledRead.reason).toBe("disabled");
      expect(calls.read).toEqual([]);
    }),
  );

  it.effect("withholds sources, a search or a message being read when the user opted out", () =>
    Effect.gen(function* () {
      const { service, state, instance, native } = yield* makeFixture();
      const optOut = Effect.sync(() => {
        state.settings = { enabled: false };
      });
      state.instances = [
        {
          ...instance,
          nativeHistory: {
            ...native,
            items: (input) => native.items(input).pipe(Effect.tap(() => optOut)),
            readSource: (input) => native.readSource(input).pipe(Effect.tap(() => optOut)),
          },
        },
      ];
      const catalog = yield* service.query({ operation: "sources" });
      if (catalog.operation !== "sources") return yield* Effect.die("wrong response");
      const sourceId = catalog.sources[0]!.id;
      const { readCursor, digest } = item;
      const ref = { sourceId, threadId: thread.nativeThreadId, readCursor, digest };
      for (const input of [
        { operation: "search", sourceId, query: "needle" },
        { operation: "read", ref },
      ] as const) {
        state.settings = { enabled: true };
        expect((yield* service.query(input).pipe(Effect.flip)).reason).toBe("disabled");
      }
      state.settings = { enabled: true };
      state.discovering = optOut;
      const sources = { operation: "sources", catalogVersion: 2 } as const;
      expect((yield* service.query(sources).pipe(Effect.flip)).reason).toBe("disabled");
      expect(yield* service.query(sources)).toMatchObject({ enabled: false, sources: [] });
    }),
  );

  it.effect("stops a read that is still going when the user opts out", () =>
    Effect.gen(function* () {
      const { service, state, instance, native, optOut } = yield* makeFixture();
      const reading = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const readSource = () =>
        Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(ended, undefined)),
        );
      state.instances = [{ ...instance, nativeHistory: { ...native, readSource } }];
      const catalog = yield* service.query({ operation: "sources" });
      if (catalog.operation !== "sources") return yield* Effect.die("wrong response");
      const { readCursor, digest } = item;
      const sourceId = catalog.sources[0]!.id;
      const read = yield* service
        .query({
          operation: "read",
          ref: { sourceId, threadId: thread.nativeThreadId, readCursor, digest },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(reading);
      yield* optOut;
      expect((yield* Fiber.join(read)).reason).toBe("disabled");
      yield* Deferred.await(ended);
    }),
  );

  it.effect("stops discovery when the user opts out, even if they opt back in before it ends", () =>
    Effect.gen(function* () {
      const { service, state, home, enumerations, optOut } = yield* makeFixture();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${home}/.claude/projects/p`, { recursive: true });
      const sources = { operation: "sources", catalogVersion: 2 } as const;
      const discovering = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.discovering = Deferred.succeed(discovering, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const discovery = yield* service.query(sources).pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(discovering);
      yield* optOut;
      state.settings = { enabled: true };
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(discovery)).reason).toBe("disabled");
      expect(enumerations).toEqual([]);
      const catalog = yield* service.query(sources);
      if (catalog.operation !== "sources") return yield* Effect.die("wrong response");
      expect(catalog.sources.map((source) => source.provider)).toContain("claudeAgent");
    }),
  );

  it.effect("binds the native reader to the server cwd, request filter and page limits", () =>
    Effect.gen(function* () {
      const { service, calls } = yield* makeFixture();
      const catalog = yield* service.query({ operation: "sources" });
      if (catalog.operation !== "sources") return yield* Effect.die("wrong response");
      const sourceId = catalog.sources[0]!.id;
      yield* service.query({
        operation: "search",
        sourceId,
        query: "needle",
        filterCwd: "/source-project",
      });
      expect(calls.list).toEqual([
        { cwd: "/operational-project", filterCwd: "/source-project", archived: false, limit: 1 },
      ]);
      expect(calls.items).toEqual([
        {
          cwd: "/operational-project",
          nativeThreadId: thread.nativeThreadId,
          query: "needle",
          limit: 20,
          maxCharsPerItem: 2000,
        },
      ]);
      yield* service.query({
        operation: "read",
        ref: {
          sourceId,
          threadId: thread.nativeThreadId,
          readCursor: item.readCursor,
          digest: item.digest,
        },
        textOffset: 101,
        maxChars: 200,
      });
      expect(calls.read).toEqual([
        {
          cwd: "/operational-project",
          nativeThreadId: thread.nativeThreadId,
          readCursor: item.readCursor,
          digest: item.digest,
          textOffset: 101,
          maxChars: 200,
        },
      ]);
    }),
  );

  it.effect("deduplicates a shared Codex identity and invalidates removed or changed sources", () =>
    Effect.gen(function* () {
      const { service, state, instance, native } = yield* makeFixture();
      state.instances = [
        instance,
        { ...instance, instanceId: ProviderInstanceId.make("codex-other") },
      ];
      const sources = yield* service.query({ operation: "sources" });
      if (sources.operation !== "sources") return yield* Effect.die("wrong response");
      expect(sources.sources).toHaveLength(1);
      expect(sources.sources[0]?.label).toBe("Shared Codex");
      state.instances = [
        {
          ...instance,
          continuationIdentity: {
            ...instance.continuationIdentity,
            continuationKey: "codex:home:/different",
          },
        },
      ];
      const missing = yield* service
        .query({ operation: "search", sourceId: sources.sources[0]!.id, query: "needle" })
        .pipe(Effect.flip);
      expect(missing.reason).toBe("missing");
      state.instances = [
        {
          ...instance,
          nativeHistory: {
            ...native,
            list: () =>
              Effect.fail(
                new ProviderNativeHistoryError({ operation: "list", reason: "unsupported" }),
              ),
          },
        },
      ];
      const unsupported = yield* service
        .query({ operation: "search", sourceId: sources.sources[0]!.id, query: "needle" })
        .pipe(Effect.flip);
      expect(unsupported.reason).toBe("unsupported");
      state.instances = [{ ...instance, enabled: false }];
      const disabledInstance = yield* service.query({ operation: "sources" });
      expect(disabledInstance.operation === "sources" && disabledInstance.sources.length).toBe(1);
      if (disabledInstance.operation !== "sources") return yield* Effect.die("wrong response");
      expect(disabledInstance.sources[0]?.status).toBe("unavailable");
      state.instances.push(instance);
      const sharedEnabled = yield* service.query({ operation: "sources" });
      expect(sharedEnabled.operation === "sources" && sharedEnabled.sources[0]?.status).toBe(
        "ready",
      );
    }),
  );

  it.effect("excludes native Codex sessions marked as T3 conversations", () =>
    Effect.gen(function* () {
      const { service, state, instance, native, calls } = yield* makeFixture();
      state.instances = [
        {
          ...instance,
          nativeHistory: {
            ...native,
            list: () =>
              Effect.succeed({ threads: [{ ...thread, originator: "T3 Code" }], nextCursor: null }),
          },
        },
      ];
      const catalog = yield* service.query({ operation: "sources" });
      if (catalog.operation !== "sources") return yield* Effect.die("wrong response");
      const result = yield* service.query({
        operation: "search",
        sourceId: catalog.sources[0]!.id,
        query: "needle",
      });
      expect(result).toEqual({
        operation: "search",
        matches: [],
        examinedItems: 0,
        nextCursor: null,
      });
      expect(calls.items).toEqual([]);
    }),
  );

  it.effect("uses another reader for the same home only after availability or API failures", () =>
    Effect.gen(function* () {
      const { service, state, instance, native, calls } = yield* makeFixture();
      state.instances = [
        {
          ...instance,
          nativeHistory: {
            ...native,
            list: () =>
              Effect.fail(
                new ProviderNativeHistoryError({ operation: "list", reason: "unsupported" }),
              ),
          },
        },
        { ...instance, instanceId: ProviderInstanceId.make("codex-compatible") },
      ];
      const sources = yield* service.query({ operation: "sources" });
      if (sources.operation !== "sources") return yield* Effect.die("wrong response");
      expect(sources.sources).toHaveLength(1);
      const request = {
        operation: "search",
        sourceId: sources.sources[0]!.id,
        query: "needle",
      } as const;
      expect((yield* service.query(request)).operation).toBe("search");
      expect(calls.list).toHaveLength(1);
      state.instances = [
        {
          ...instance,
          nativeHistory: {
            ...native,
            list: () =>
              Effect.fail(new ProviderNativeHistoryError({ operation: "list", reason: "changed" })),
          },
        },
        { ...instance, instanceId: ProviderInstanceId.make("codex-compatible") },
      ];
      expect((yield* service.query(request).pipe(Effect.flip)).reason).toBe("changed");
      expect(calls.list).toHaveLength(1);
    }),
  );
});

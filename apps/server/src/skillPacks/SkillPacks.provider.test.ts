import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginOperationInput,
  PluginOperationResult,
  ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import { decodeFeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import {
  defineFeatureSkillPack,
  skillPackHash,
  SkillPackProviderResponse,
} from "@t3tools/plugin-api/feature-skill-pack";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { compileFeatureOperations, makeFeatureInvoker } from "../plugins/FeatureRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SkillPackHost from "./SkillPackHost.ts";
import * as SkillPacks from "./SkillPacks.ts";
import { claudeProvider, dependencies } from "./SkillPacks.testkit.ts";

const environmentId = EnvironmentId.make("environment:pstack-provider");
const projectId = ProjectId.make("project:pstack-provider");
const generation = "gen-pstack";

const pstack = defineFeatureSkillPack({ prefix: "pstack" });
const markdown = "---\nname: architect\n---\nDesign.\n";
const script = {
  path: "skills/statechart/scripts/statechart",
  content: `#!/bin/sh\n${"# padding\n".repeat(8_000)}exit 0\n`,
  executable: true,
};
const decodePack = Schema.decodeUnknownSync(SkillPackProviderResponse);
const readPack = pstack.implement({
  version: "test",
  skills: { architect: markdown },
  files: [script],
});
const release = decodeFeaturePluginSelection({
  format: 1,
  plugins: [
    {
      enabled: true,
      release: {
        format: 29,
        ...featureHostCompatibility,
        pluginId: "t3/pstack",
        releaseId: "pstack-test",
        skillPack: pstack.skillPack,
        operations: [pstack.operation],
        contributions: [],
        artifacts: {
          node: { entry: "https://example.test/mf-manifest.json", expose: "./feature" },
        },
      },
    },
  ],
}).plugins[0]!.release;

const layerRecords = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer,
  OrchestrationEventStore.layer,
).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.tap((context) =>
    Context.get(context, ProjectStore.ProjectStoreV2).apply({
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-12-01T00:00:00.000Z",
      sequence: 1,
      eventId: EventId.make("event:pstack-provider"),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "pstack provider",
        workspaceRoot: "/workspace/pstack-provider",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    }),
  ),
);

/** The real plugin operation behind the host's dispatcher, as an installed release runs it. */
const makeProvider = Effect.fn("makeProvider")(function* (
  fault?: "hash" | "tiny-chunk",
  beforeRead: (input: PluginOperationInput) => Effect.Effect<void> = () => Effect.void,
) {
  const context = yield* Layer.build(layerRecords);
  const scope = yield* Scope.fork(yield* Effect.scope);
  const invoke = yield* makeFeatureInvoker(
    new Map([
      [
        release.pluginId,
        {
          releaseId: release.releaseId,
          generation,
          scope,
          queryWorker: undefined,
          operations: compileFeatureOperations([readPack], release),
        },
      ],
    ]),
    () => false,
  ).pipe(Effect.provide(context));
  const calls: PluginOperationInput[] = [];
  const entry: ServerFeaturePlugin = {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: featureHostCompatibility.hostApiVersion,
    available: true,
    generation,
    operations: [...release.operations],
    ...(release.skillPack && { skillPack: release.skillPack }),
    modelRoles: [
      {
        localId: "architect-runners",
        title: "architect runners",
        kind: "panel",
        defaults: [{ kind: "inherit" }],
      },
      {
        localId: "feature-refactoring",
        title: "feature, refactoring",
        kind: "pool",
        defaults: [{ kind: "model", model: "claude-opus-5-5" }],
      },
    ],
  };
  const catalog: ServerFeaturePlugin[] = [entry];
  const runtime: SkillPackHost.SkillPackBinding["runtime"] = {
    get catalog() {
      return catalog;
    },
    catalogChanges: Stream.succeed(catalog),
    invoke: (input, principal) => {
      calls.push(input);
      return beforeRead(input).pipe(
        Effect.andThen(invoke(input, principal)),
        Effect.provide(context),
        Effect.map((result): PluginOperationResult => {
          if (!fault) return result;
          const value = decodePack(result.value);
          if (fault === "hash" && "hash" in value)
            return { ...result, value: { ...value, hash: "0".repeat(16) } };
          if (fault === "tiny-chunk" && "data" in value)
            return { ...result, value: { data: "AA==" } };
          return result;
        }),
      );
    },
  };
  const bind = SkillPacks.bindFeatureRuntime(runtime).pipe(Effect.provide(context));
  return { bind, calls, catalog, entry };
});

const makeLayers = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pstack-provider-" });
  const providers = dependencies(
    root,
    [claudeProvider],
    ServerSettings.layerTest({
      pluginModelRoles: {
        "t3/pstack/architect-runners": [
          {
            kind: "model",
            selection: { instanceId: claudeProvider.instanceId, model: "claude-fable-5-2" },
          },
        ],
      },
    }),
  );

  const { stateDir } = yield* ServerConfig.deriveServerPaths(root, undefined);
  return {
    stateDir,
    provider: SkillPacks.layer.pipe(
      Layer.provideMerge(SkillPackHost.layer),
      Layer.provide(providers),
    ),
  };
});

const architect = { text: "$pstack:architect design it", records: [], projectId };

it.layer(NodeServices.layer)("SkillPacks with an installed provider", (it) => {
  it.effect("serves the provider's pack with T3's roles and reuses it after a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const layers = yield* makeLayers;
      const provider = yield* makeProvider();
      const packDir = path.join(layers.stateDir, "plugin-skill-packs", "pstack", "pack-v4");
      // The user's saved seats stay authoritative over the provider's defaults.
      const first = yield* Effect.gen(function* () {
        yield* provider.bind;
        const pack = yield* SkillPacks.SkillPacks;
        const catalog = yield* pack.catalog;
        assert.isTrue(catalog?.some((skill) => skill.name === "pstack:architect"));
        assert.isTrue(catalog?.every((skill) => skill.path.startsWith(packDir)));
        return (yield* pack.expandComposer(architect, { createdBy: "user" })).text;
      }).pipe(Effect.provide(layers.provider));
      assert.include(first, `<pstack>: ${packDir}\n`);
      assert.include(first, "- architect runners: t3/pstack/architect-runners (panel, 1 seat)");
      assert.include(first, "- feature, refactoring: t3/pstack/feature-refactoring (pool)");
      assert.notInclude(first, "providerInstanceId");
      // One index read, then chunks; every read is project-scoped and names no path.
      const calls = provider.calls.length;
      assert.isAbove(calls, 2);
      const offsets = provider.calls.map(
        (call) => (call.input as { offset: number | null }).offset,
      );
      assert.deepEqual(offsets.slice(0, 2), [null, 0]);
      assert.isAbove(offsets[2]!, 0);
      assert.deepEqual(
        offsets.slice(1),
        offsets.slice(1).sort((a, b) => a! - b!),
      );
      for (const call of provider.calls)
        assert.deepEqual(call.scope, { type: "project", environmentId, projectId });
      const markdownPath = "skills/architect/SKILL.md";
      assert.equal(yield* fs.readFileString(path.join(packDir, markdownPath)), markdown);
      assert.equal(yield* fs.readFileString(path.join(packDir, script.path)), script.content);
      assert.equal(
        yield* fs.readFileString(path.join(packDir, ".t3-skill-pack-hash")),
        skillPackHash([
          { packPath: markdownPath, executable: false, bytes: new TextEncoder().encode(markdown) },
          {
            packPath: script.path,
            executable: true,
            bytes: new TextEncoder().encode(script.content),
          },
        ]),
      );
      assert.equal((yield* fs.stat(path.join(packDir, script.path))).mode & 0o111, 0o111);

      // A restarted server finds the same release's pack on disk and makes no call.
      const restarted = yield* Effect.gen(function* () {
        yield* provider.bind;
        return yield* (yield* SkillPacks.SkillPacks).catalog;
      }).pipe(Effect.provide(layers.provider));
      assert.isTrue(restarted?.some((skill) => skill.name === "pstack:architect"));
      assert.equal(provider.calls.length, calls);
    }).pipe(Effect.scoped),
  );

  it.effect("offers nothing and says why when the provider cannot answer", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const layers = yield* makeLayers;
      const provider = yield* makeProvider();
      yield* Effect.gen(function* () {
        const pack = yield* SkillPacks.SkillPacks;
        assert.equal(yield* pack.catalog, undefined);
        assert.strictEqual(yield* pack.expandComposer(architect, { createdBy: "user" }), architect);
        yield* provider.bind;
        provider.catalog[0] = { ...provider.entry, available: false };
        assert.equal(yield* pack.catalog, undefined);
        const expanded = (yield* pack.expandComposer(architect, { createdBy: "user" })).text;
        assert.include(expanded, "The pstack plugin is off. Enable pstack in Settings → Plugins");
        assert.notInclude(expanded, "<t3_pstack>");
        assert.equal(provider.calls.length, 0);
      }).pipe(Effect.provide(layers.provider));

      const fs = yield* FileSystem.FileSystem;
      const packDir = path.join(layers.stateDir, "plugin-skill-packs", "pstack", "pack-v4");
      for (const fault of ["hash", "tiny-chunk"] as const) {
        const rejected = yield* makeProvider(fault);
        const expanded = yield* Effect.gen(function* () {
          yield* rejected.bind;
          return yield* (yield* SkillPacks.SkillPacks).expandComposer(architect, {
            createdBy: "user",
          });
        }).pipe(Effect.provide(layers.provider));
        assert.include(
          expanded.text,
          "pstack is unavailable: The pstack plugin supplied an invalid pack.",
        );
        assert.isFalse(yield* fs.exists(packDir));
        if (fault === "tiny-chunk") assert.lengthOf(rejected.calls, 2);
      }

      const firstChunk = yield* Deferred.make<void>();
      const nextChunk = yield* Deferred.make<void>();
      const slow = yield* makeProvider(undefined, (input: PluginOperationInput) => {
        const { offset } = input.input as { offset: number | null };
        return offset === null
          ? Effect.void
          : Deferred.succeed(offset === 0 ? firstChunk : nextChunk, undefined).pipe(
              Effect.andThen(Effect.sleep("20 seconds")),
            );
      });
      const pending = yield* Effect.gen(function* () {
        yield* slow.bind;
        return yield* (yield* SkillPacks.SkillPacks).expandComposer(architect, {
          createdBy: "user",
        });
      }).pipe(Effect.provide(layers.provider), Effect.forkChild);
      yield* Deferred.await(firstChunk);
      yield* TestClock.adjust("20 seconds");
      yield* Deferred.await(nextChunk);
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(pending).pipe(
        Effect.timeout("3 seconds"),
        TestClock.withLive,
      );
      assert.include(result.text, "did not supply its skills in time");
      assert.lengthOf(slow.calls, 3);
      assert.deepEqual(yield* fs.readDirectory(path.dirname(packDir)), []);
    }).pipe(Effect.scoped),
  );
});

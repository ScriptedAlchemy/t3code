import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  BrowserCredentialError,
  type BrowserCredentialBinding,
} from "@t3tools/contracts/browserCredential";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import { makeSecretProviderDefinitionRegistry } from "@t3tools/secret-provider-core/shared/definition";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Tracer from "effect/Tracer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as SecretResolver from "./SecretResolver.ts";
import * as ApprovedSecretUse from "./ApprovedSecretUse.ts";
import * as BrowserCredentialTargets from "../preview/BrowserCredentialTargets.ts";
import * as Catalog from "./SecretProviderCatalog.ts";
import * as Settings from "../serverSettings.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import {
  layerAgentSession,
  layerGrantor,
  layerWithThreadState,
} from "../../testkit/SecretApprovalHarness.ts";

const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");
const agentInstanceId = ProviderInstanceId.make("codex");
const caller = { threadId, providerInstanceId: agentInstanceId, providerSessionId: "session-a" };
const browserUse: BrowserCredentialBinding = {
  version: 1,
  useId: "browser-use",
  environmentId: EnvironmentId.make("browser-environment"),
  threadId,
  executionHostId: "browser-host",
  adapterId: "server-browser",
  browserSessionId: "browser-session",
  sessionGeneration: 1,
  profileId: "browser-profile",
  tabId: "tab",
  tabIncarnation: "tab-incarnation",
  frameId: "frame",
  documentId: "document",
  fieldId: "field",
  origin: "https://login.example.test",
  formActionOrigin: "https://login.example.test",
  fieldName: "Password",
  fieldType: "password",
};
const principal: AuthenticatedSession = {
  sessionId: AuthSessionId.make("secret-grantor"),
  subject: "owner",
  method: "browser-session-cookie",
  scopes: [AuthOrchestrationOperateScope, AuthProvidersManageScope],
};

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
/** Reads `fake://` references from `values` while unlocked, as a password manager would. */
const fakeVault = () => {
  const state = {
    unlocked: true,
    reads: 0,
    values: new Map([["fake://github/token", "ghp_from_vault"]]),
  };
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() => {
        state.reads += 1;
        return references.map((reference) =>
          state.unlocked ? state.values.get(reference) : undefined,
        );
      }),
  });
  return { state, driver };
};

const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly threadId?: ThreadId;
    readonly delivery?: "file";
    readonly fields?: ReadonlyArray<{
      readonly name: string;
      readonly label: string;
      readonly optional?: boolean;
    }>;
    readonly directory?: string;
    readonly runStatus?: string;
    readonly removeFails?: boolean;
    readonly failedRecords?: number;
    readonly vault?: ReturnType<typeof fakeVault>;
    readonly stored?: Map<string, Uint8Array>;
    readonly initialStatus?: "pending" | "saved";
    readonly browserUse?: BrowserCredentialBinding;
    readonly field?: {
      changed: boolean;
      readonly end: Deferred.Deferred<"expired" | "revoked">;
    };
  } = {},
) =>
  Effect.gen(function* () {
    const stored = options.stored ?? new Map<string, Uint8Array>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let secretStatus: string = options.initialStatus ?? "pending";
    let secretEnd: "used" | "expired" | "revoked" | undefined;
    let failedRecords = options.failedRecords ?? 0;
    const requestThreadId = options.threadId ?? threadId;
    const vaultProvider = options.vault ?? fakeVault();
    const layerDependencies = Layer.mergeAll(
      Layer.effect(
        BrowserCredentialTargets.BrowserCredentialTargets,
        Effect.map(
          BrowserCredentialTargets.make(EnvironmentId.make("browser-environment")),
          (real) => ({
            ...real,
            validateRequest: (binding, requestId) =>
              Effect.suspend(() => {
                assert.deepEqual(binding, options.browserUse);
                assert.equal(requestId, turnItemId);
                return options.field?.changed === true
                  ? Effect.fail(new BrowserCredentialError({ reason: "stale" }))
                  : Effect.void;
              }),
            awaitEnd: () =>
              options.field === undefined ? Effect.never : Deferred.await(options.field.end),
          }),
        ),
      ).pipe(Layer.provide(NodeCrypto.layer)),
      NodeCrypto.layer,
      NodeServices.layer,
      Settings.layerTest({
        secretProviders: { [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } },
      }),
      Layer.succeed(Catalog.SecretProviderCatalog, {
        drivers: [vaultProvider.driver],
        definitions: makeSecretProviderDefinitionRegistry([vaultProvider.driver.definition]),
        descriptors: [],
        isAvailable: (kind) => kind === FAKE_KIND,
      }),
      layerAgentSession({
        providerSessionId: "orchestrator-provider-session",
        threadId: requestThreadId,
        credential: caller.providerSessionId,
      }),
      layerGrantor(principal),
      Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          ...(options.directory === undefined ? {} : { directory: options.directory }),
          get: (name) => Effect.yieldNow.pipe(Effect.as(Option.fromNullishOr(stored.get(name)))),
          set: (name, value) => Effect.sync(() => void stored.set(name, value)),
          create: (name, value) =>
            stored.has(name)
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new PlatformError.PlatformError(
                      new PlatformError.SystemError({
                        _tag: "AlreadyExists",
                        module: "FileSystem",
                        method: "open",
                      }),
                    ),
                  } as never),
                )
              : Effect.sync(() => void stored.set(name, value)),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = stored.get(name);
              if (existing) return existing;
              const value = new Uint8Array(bytes).fill(7);
              stored.set(name, value);
              return value;
            }),
          remove: (name) =>
            options.removeFails
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("read-only"),
                  }),
                )
              : Effect.sync(() => void stored.delete(name)),
        }),
      ),
      layerWithThreadState({
        getThreadEventSequence: () => Effect.succeed(0),
        streamStoredEventsFrom: () => Stream.never,
        // Reads yield like a real store, so two answers can both see a pending card.
        getThreadRecords: () =>
          Effect.yieldNow.pipe(
            Effect.as({
              thread: { id: requestThreadId, projectId, archivedAt: null, deletedAt: null },
              runs: [
                {
                  id: "run-1",
                  ordinal: 1,
                  status: options.runStatus ?? "running",
                  rootNodeId: "node-root",
                  activeAttemptId: "attempt-1",
                  providerInstanceId: agentInstanceId,
                  providerThreadId: "provider-thread",
                },
              ],
              providerThreads: [
                {
                  id: "provider-thread",
                  providerInstanceId: agentInstanceId,
                  providerSessionId: "orchestrator-provider-session",
                  status: "active",
                },
              ],
              turnItems: [
                {
                  id: turnItemId,
                  threadId: requestThreadId,
                  runId: "run-1",
                  nodeId: "node-root",
                  type: "secret_request",
                  label: "GitHub token",
                  reason: "Used as GH_TOKEN.",
                  url: "https://github.com/settings/tokens",
                  ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
                  ...(options.fields === undefined ? {} : { fields: options.fields }),
                  ...(options.browserUse === undefined ? {} : { browserUse: options.browserUse }),
                  secretStatus,
                  ...(secretEnd === undefined ? {} : { secretEnd }),
                },
              ],
            } as never),
          ),
        dispatch: (command) => {
          if (command.type === "secret_request.record" && failedRecords > 0) {
            failedRecords -= 1;
            return Effect.fail(new Error("orchestrator unavailable") as never);
          }
          return Effect.sync(() => {
            dispatched.push(command);
            if (
              command.type === "secret_request.record" &&
              // Mirrors the orchestrator: a saved card closes once, with its reason.
              (secretStatus === "pending" ||
                (secretStatus === "saved" &&
                  command.secretStatus === "cancelled" &&
                  command.secretEnd !== undefined))
            ) {
              secretStatus = command.secretStatus;
              secretEnd = command.secretEnd;
            }
            return {} as never;
          });
        },
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* SecretRequests.SecretRequests;
      return yield* body({ service, stored, dispatched });
    }).pipe(
      Effect.provide(
        SecretRequests.layer.pipe(
          Layer.provide(ApprovedSecretUse.layer),
          // The agent session's runtime builds the shared resolver over its own empty settings.
          Layer.provide(Layer.fresh(SecretResolver.layer)),
          Layer.provide(layerDependencies),
        ),
      ),
    );
  });

const fill = (
  service: SecretRequests.SecretRequests["Service"],
  ref: SecretRef,
  binding = browserUse,
) =>
  service.fillBrowserField({ ref, projectId, caller, binding }, (value, validate) =>
    validate.pipe(Effect.as(value)),
  );

const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");

const valuesOf = (stored: Map<string, Uint8Array>) =>
  Array.from(stored.entries())
    .filter(([name]) => name !== "secret-request-salt")
    .map(([, bytes]) => new TextDecoder().decode(bytes));

it.effect("a saved answer becomes a one-use ref, and the thread only learns it was saved", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.equal(dispatched.length, 1);
      assert.include(dispatched[0] as object, {
        type: "secret_request.record",
        secretStatus: "saved",
        url: "https://github.com/settings/tokens",
      });
      assert.notInclude(Object.values(dispatched[0] as object).map(String), "ghp_secret");

      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.include(again.message, "already used");
    }),
  ),
);

const referenceAnswer = {
  threadId,
  turnItemId,
  answer: { type: "reference", reference: { provider: vault, reference: "fake://github/token" } },
} as const;

it.effect("a reference is read when answered and kept for one use", () => {
  const provider = fakeVault();
  return withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        yield* service.answer(referenceAnswer, principal);
        assert.equal(provider.state.reads, 1);
        assert.notInclude(JSON.stringify(dispatched), "fake://");
        assert.deepEqual(
          valuesOf(stored).map((row) => JSON.parse(row)),
          [{ projectId, value: "ghp_from_vault", savedAt: 0 }],
        );
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* TestClock.setTime(SECRET_FILE_TTL_MS);
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
        assert.deepEqual(valuesOf(stored), []);
        // The card keeps saying "saved", as it does upstream.
        assert.lengthOf(dispatched, 1);
        const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
        assert.equal(again.reason, "ref_unavailable");
      }),
    { vault: provider },
  );
});

it.effect("a locked vault leaves the card pending until a fresh read succeeds", () => {
  const provider = fakeVault();
  provider.state.unlocked = false;
  return withService(
    ({ service, dispatched, stored }) =>
      Effect.gen(function* () {
        const locked = yield* service.answer(referenceAnswer).pipe(Effect.flip);
        assert.equal(locked.reason, "reference_unreadable");
        assert.include(locked.message, '"Vault"');
        assert.deepEqual(dispatched, []);
        assert.deepEqual(valuesOf(stored), []);
        provider.state.unlocked = true;
        yield* service.answer(referenceAnswer);
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
      }),
    { vault: provider },
  );
});

it.effect("a file request leaves no stored copy or marker", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-default-" });
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          yield* service.answer(referenceAnswer, principal);
          const save = service.saveToFile({
            threadId,
            turnItemId,
          });
          const file = singleFile(yield* save);
          assert.equal(yield* fs.readFileString(file), "ghp_from_vault");
          assert.deepEqual(valuesOf(stored), []);
          assert.deepEqual(yield* save, { file });
        }),
      { delivery: "file", directory },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a browser reference is read only for the approved field", () => {
  const provider = fakeVault();
  return withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer(referenceAnswer, principal);
        assert.equal(provider.state.reads, 0);
        assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_from_vault")));
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(yield* fill(service, ref), "ghp_from_vault");
        assert.equal((yield* fill(service, ref).pipe(Effect.flip)).reason, "ref_unavailable");
        assert.equal(provider.state.reads, 1);
      }),
    { vault: provider, browserUse },
  );
});

it.effect("a stored value expires after 24 hours", () =>
  withService(({ service, stored }) =>
    Effect.gen(function* () {
      yield* service.answer(referenceAnswer);
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      yield* TestClock.adjust("25 hours");
      assert.equal(
        (yield* service.consume({ ref, projectId }).pipe(Effect.flip)).reason,
        "ref_expired",
      );
      assert.deepEqual(valuesOf(stored), []);
    }),
  ),
);

it.effect("a reference to a secret provider that is not configured fails", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      const error = yield* service
        .answer(
          {
            threadId,
            turnItemId,
            answer: {
              type: "reference",
              reference: {
                provider: SecretProviderId.make("constructor"),
                reference: "fake://github/token",
              },
            },
          },
          principal,
        )
        .pipe(Effect.flip);
      assert.equal(error.reason, "reference_unreadable");
      assert.deepEqual(dispatched, []);
    }),
  ),
);

it.effect("a legacy typed value survives a failed delete and goes to just one racing reader", () =>
  Effect.gen(function* () {
    const ref = SecretRef.make("secret-ref:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const name = "secret-request-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const stored = new Map([
      [
        name,
        new TextEncoder().encode(
          JSON.stringify({ threadId, turnItemId, projectId, savedAt: 0, value: "synthetic" }),
        ),
      ],
    ]);
    const consume = withService(
      ({ service }) => service.consume({ ref, projectId }).pipe(Effect.flip),
      { stored, removeFails: true },
    );
    assert.equal((yield* consume).reason, "consume_failed");
    assert.isTrue(stored.has(name));
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const read = service.consume({ ref, projectId }).pipe(Effect.option);
          const results = yield* Effect.all([read, read], { concurrency: "unbounded" });
          assert.deepEqual(
            results.filter(Option.isSome).map((result) => result.value),
            ["synthetic"],
          );
          assert.isFalse(stored.has(name));
        }),
      { stored },
    );
  }),
);

it.effect("startup revokes stale approvals without offering their files as retries", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-upgrade-" });
    const stored = new Map<string, Uint8Array>();
    const file = yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer(referenceAnswer);
          return singleFile(yield* service.saveToFile({ threadId, turnItemId }));
        }),
      { directory, stored, delivery: "file" },
    );
    const name = "secret-request-" + path.basename(file);
    const ref = SecretRef.make("secret-ref:" + path.basename(file));
    const encoder = new TextEncoder();
    stored.set(
      name,
      encoder.encode(
        JSON.stringify({
          threadId,
          turnItemId,
          projectId,
          savedAt: 0,
          approvalId: "old-approval",
        }),
      ),
    );
    stored.set("secret-use-handover", encoder.encode("host"));
    stored.set("unknown", encoder.encode("unrelated"));
    const older = "secret-request-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const delivered = "secret-request-cccccccccccccccccccccccccccccccc";
    stored.set(
      older,
      encoder.encode(JSON.stringify({ projectId, savedAt: 0, approvalId: "older" })),
    );
    stored.set(
      delivered,
      encoder.encode(JSON.stringify({ projectId, savedAt: 0, deliveredFile: true })),
    );
    const oldFile = path.join(directory, "files", older.slice("secret-request-".length));
    const typedFile = path.join(directory, "files", delivered.slice("secret-request-".length));
    yield* fs.writeFileString(oldFile, "synthetic");
    yield* fs.writeFileString(typedFile, "delivered");
    for (const key of stored.keys())
      yield* fs.writeFileString(path.join(directory, key + ".bin"), "");
    yield* withService(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          assert.include(dispatched[0] as object, {
            secretStatus: "cancelled",
            secretEnd: "revoked",
          });
          assert.isFalse(stored.has(name));
          assert.isFalse(yield* fs.exists(file));
          assert.isTrue(stored.has("unknown"));
          assert.isFalse(stored.has(older));
          assert.isFalse(yield* fs.exists(oldFile));
          assert.isFalse(stored.has(delivered));
          assert.isTrue(yield* fs.exists(typedFile));
          assert.equal(
            (yield* service.consume({ ref, projectId }).pipe(Effect.flip)).reason,
            "ref_unavailable",
          );
          assert.equal(
            (yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip)).reason,
            "not_a_file_request",
          );
        }),
      { directory, stored, delivery: "file", initialStatus: "saved" },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a pasted secret can be read through a reference, and a locked provider writes nothing",
  () => {
    const vaultProvider = fakeVault();
    const { state } = vaultProvider;
    state.unlocked = false;
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const input = {
              threadId,
              requestNamespace: "composer",
              requestKey: "key-1",
              reference: { provider: vault, reference: "fake://github/token" },
            };
            const locked = yield* service.savePasted(input).pipe(Effect.flip);
            assert.equal(locked.reason, "reference_unreadable");
            assert.isFalse(yield* fs.exists(`${directory}/files`));

            state.unlocked = true;
            const file = Option.getOrThrow(yield* service.savePasted(input));
            assert.equal(yield* fs.readFileString(file), "ghp_from_vault");
          }),
        { directory, vault: vaultProvider },
      );
    }).pipe(Effect.provide(NodeServices.layer));
  },
);

it.effect("a ref only works in the project it was entered for", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const elsewhere = yield* service
        .consume({ ref, projectId: ProjectId.make("project-other") })
        .pipe(Effect.flip);
      assert.include(elsewhere.message, "does not exist");
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

it.effect("declining stores nothing, and a request is answered once", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(valuesOf(stored), []);
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
      const late = yield* service
        .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
        .pipe(Effect.flip);
      assert.include(late.message, "already answered");
      assert.equal(dispatched.length, 1);
      assert.deepEqual(valuesOf(stored), []);
    }),
  ),
);

it.effect("traces and counts a saved answer without ever recording the value", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counted = Metric.snapshot.pipe(
      Effect.map((snapshots) => {
        const found = snapshots.find(
          (snapshot) =>
            snapshot.id === "t3_secret_refs_consumed_total" &&
            snapshot.attributes?.result === "used",
        );
        return found?.type === "Counter" ? Number(found.state.count) : 0;
      }),
    );
    const before = yield* counted;
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* service.consume({ ref, projectId });
      }),
    ).pipe(Effect.withTracer(tracer));
    assert.equal((yield* counted) - before, 1);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.answer");
    assert.include(recorded, "SecretRequests.consume");
    assert.isFalse(recorded.some((value) => value.includes("ghp_secret")));
  }),
);

it.effect("works in threads with long ids, such as a delegated subagent's", () => {
  const delegatedThreadId = ThreadId.make(
    `thread:delegated-task:command%3Amcp%3A${"a".repeat(36)}%3Adelegate-task%3Arelease-notes-v0.2.0-${"b".repeat(40)}`,
  );
  return withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId: delegatedThreadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.isTrue(Array.from(stored.keys()).every((name) => name.length < 100));
        const ref = Option.getOrThrow(
          yield* service.savedRef({ threadId: delegatedThreadId, turnItemId }),
        );
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { threadId: delegatedThreadId },
  );
});

it.effect("refuses an answer once the agent that asked has stopped", () =>
  withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        const late = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.include(late.message, "has stopped");
        assert.deepEqual(valuesOf(stored), []);
        assert.equal(dispatched.length, 0);
      }),
    { runStatus: "completed" },
  ),
);

const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;

it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const stored = new Map<string, Uint8Array>();
    const file = yield* withService(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token'$(id)" },
          });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          const file = singleFile(
            yield* service.saveToFile({
              threadId,
              turnItemId,
            }),
          );
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          assert.deepEqual(valuesOf(stored), []);
          assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.deepEqual(
            yield* service.saveToFile({
              threadId,
              turnItemId,
            }),
            { file },
          );
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory, stored },
    );

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory, stored });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory, stored });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields request keeps each value apart and delivers one file per field", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const answer = (values: Record<string, string>) =>
            service.answer({ threadId, turnItemId, answer: { type: "save", values } });
          // An older client answers with one secret; a partial answer is just as wrong.
          for (const wrong of [
            service.answer({ threadId, turnItemId, answer: { type: "save", secret: "pw" } }),
            answer({ email: "qa@acme.dev" }),
            answer({ email: "qa@acme.dev", password: "pw", extra: "x" }),
          ]) {
            assert.equal((yield* wrong.pipe(Effect.flip)).reason, "fields_mismatch");
          }
          assert.deepEqual(valuesOf(stored), []);
          // A failed record removes every field's value, not just the first.
          const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(Effect.flip);
          assert.equal(failed.reason, "record_failed");
          assert.deepEqual(valuesOf(stored), []);

          yield* answer({ email: "qa@acme.dev", password: "hunter2" });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          assert.deepEqual((dispatched[0] as { fields?: unknown }).fields, [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
            { name: "host", label: "Host", optional: true },
          ]);
          assert.notInclude(JSON.stringify(dispatched), "hunter2");
          const saved = yield* service.saveToFile({
            threadId,
            turnItemId,
          });
          assert.isTrue("files" in saved);
          const files = "files" in saved ? saved.files : {};
          assert.deepEqual(Object.keys(files), ["email", "password"]);
          assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
          assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
          assert.deepEqual(valuesOf(stored), []);
        }),
      {
        delivery: "file",
        directory,
        failedRecords: 1,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
          { name: "host", label: "Host", optional: true },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret the card promised to keep from the agent is never written to a file", () =>
  withService(({ service, stored }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
      assert.equal(refused.reason, "not_a_file_request");
      assert.isTrue(valuesOf(stored).some((value) => value.includes("ghp_secret")));
    }),
  ),
);

it.effect("a pasted secret goes straight to an owner-only file, with no card", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "4829'$(id) 16";
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const save = (requestKey: string, value: string, requestNamespace = "session-a") =>
            service.savePasted({ threadId, requestNamespace, requestKey, value });
          const file = Option.getOrThrow(yield* save("key-1", pasted));
          assert.equal(path.dirname(file), path.join(directory, "files"));
          assert.match(path.basename(file), /^[0-9a-f]{32}$/);
          assert.equal(yield* fs.readFileString(file), pasted);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // No card and no stored copy: the thread never hears of it.
          assert.deepEqual(dispatched, []);
          assert.deepEqual(valuesOf(stored), []);
          // A retry with the same key and value gets the same file. Another value gets none, and
          // the file stays unchanged for a command already holding its path.
          assert.deepEqual(yield* save("key-1", pasted), Option.some(file));
          assert.isTrue(Option.isNone(yield* save("key-1", "other")));
          for (const [index, value] of ["\uFEFFmarked", "broken\uD800", "\uFEFF"].entries()) {
            const saved = yield* save(`bytes-${index}`, value);
            assert.isTrue(Option.isSome(saved));
            assert.deepEqual(yield* save(`bytes-${index}`, value), saved);
            assert.isTrue(Option.isNone(yield* save(`bytes-${index}`, "marked")));
          }
          assert.equal(yield* fs.readFileString(file), pasted);
          // Another key, or the same key from another provider session, gets its own file.
          assert.notDeepEqual(yield* save("key-2", "x"), Option.some(file));
          assert.notDeepEqual(yield* save("key-1", "y", "session-b"), Option.some(file));
          assert.equal(yield* fs.readFileString(file), pasted);
          // Its name is not a ref to the value.
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }).pipe(Effect.withTracer(tracer)),
      { directory },
    );
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a typed browser answer stays in memory and is bound to one approved field", () => {
  const provider = fakeVault();
  return withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        const secret = "  browser-password\t ";
        const answer = {
          threadId,
          turnItemId,
          answer: { type: "save" as const, secret },
        };
        assert.equal((yield* service.answer(answer).pipe(Effect.flip)).reason, "fields_mismatch");
        assert.deepEqual(valuesOf(stored), []);
        yield* service.answer(answer, principal);
        assert.equal(dispatched.length, 1);
        assert.deepEqual(
          (dispatched[0] as { readonly browserUse?: BrowserCredentialBinding }).browserUse,
          browserUse,
        );
        assert.notInclude(JSON.stringify(dispatched), secret);
        assert.isFalse(valuesOf(stored).some((value) => value.includes("browser-password")));
        assert.isTrue(
          valuesOf(stored).every((value) => JSON.parse(value).approvalId !== undefined),
        );
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(
          (yield* service.consume({ ref, projectId }).pipe(Effect.flip)).reason,
          "ref_unavailable",
        );
        assert.equal(
          (yield* service
            .saveToFile({
              threadId,
              turnItemId,
            })
            .pipe(Effect.flip)).reason,
          "not_a_file_request",
        );
        for (const binding of [
          { ...browserUse, origin: "https://other.example.test" },
          { ...browserUse, fieldId: "other-field" },
          { ...browserUse, formActionOrigin: "https://other.example.test" },
        ]) {
          assert.equal(
            (yield* fill(service, ref, binding).pipe(Effect.flip)).reason,
            "ref_unavailable",
          );
        }
        assert.equal(yield* fill(service, ref), secret);
        assert.equal(provider.state.reads, 0);
        assert.equal((yield* fill(service, ref).pipe(Effect.flip)).reason, "ref_unavailable");
      }),
    { vault: provider, browserUse },
  );
});

it.effect("browser fill cannot claim an unrelated legacy typed reference", () =>
  withService(({ service, stored }) =>
    Effect.gen(function* () {
      const ref = SecretRef.make("secret-ref:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      stored.set(
        "secret-request-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        new TextEncoder().encode(
          '{"projectId":"project-1","value":"legacy-typed-value","savedAt":0}',
        ),
      );
      assert.equal((yield* fill(service, ref).pipe(Effect.flip)).reason, "ref_unavailable");
      // A refused destination does not consume the existing non-browser request.
      assert.equal(yield* service.consume({ ref, projectId }), "legacy-typed-value");
    }),
  ),
);

it.effect("browser approval metadata cannot restore a typed value after host restart", () =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const ref = yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer(
            {
              threadId,
              turnItemId,
              answer: { type: "save", secret: "ephemeral-browser-password" },
            },
            principal,
          );
          return Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        }),
      { stored, browserUse },
    );
    assert.isFalse(valuesOf(stored).some((value) => value.includes("ephemeral-browser-password")));
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          assert.equal((yield* fill(service, ref).pipe(Effect.flip)).reason, "ref_unavailable");
        }),
      { stored, browserUse, initialStatus: "saved" },
    );
  }),
);

it.effect("a browser card closes with its field and tells the person what happened", () =>
  Effect.gen(function* () {
    const answer = {
      threadId,
      turnItemId,
      answer: { type: "save" as const, secret: "synthetic-browser-password" },
    };
    const late = { changed: true, end: yield* Deferred.make<"expired" | "revoked">() };
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          const refused = yield* service.answer(answer, principal).pipe(Effect.flip);
          assert.equal(refused.reason, "browser_field_ended");
          assert.notMatch(refused.message, /secretRef|request_secret/);
          assert.deepEqual(valuesOf(stored), []);
        }),
      { browserUse, field: late },
    );
    const approved = { changed: false, end: yield* Deferred.make<"expired" | "revoked">() };
    yield* withService(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer(answer, principal);
          yield* Deferred.succeed(approved.end, "revoked");
          yield* TestClock.adjust("0 millis");
          assert.include(dispatched.at(-1) as object, {
            secretStatus: "cancelled",
            secretEnd: "revoked",
          });
        }),
      { browserUse, field: approved },
    );
  }),
);

it.effect.each([
  { outcome: "filled", card: { secretEnd: "used" } },
  { outcome: "uncertain", card: { secretEnd: "used", fillUncertain: true } },
  { outcome: "refused", card: { secretEnd: "revoked" } },
] as const)("a browser card says how its fill ended: $outcome", ({ outcome, card }) =>
  withService(
    ({ service, dispatched }) =>
      Effect.gen(function* () {
        yield* service.answer(
          {
            threadId,
            turnItemId,
            answer: { type: "save", secret: "synthetic-browser-password" },
          },
          principal,
        );
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* service.fillBrowserField(
          { ref, projectId, caller, binding: browserUse, outcome: () => outcome },
          (_, validate) => validate,
        );
        const { secretEnd, fillUncertain } = dispatched.at(-1) as {
          readonly secretEnd?: string;
          readonly fillUncertain?: boolean;
        };
        assert.deepEqual({ secretEnd, fillUncertain }, { fillUncertain: undefined, ...card });
      }),
    { browserUse },
  ),
);

it.effect("an unused browser approval closes when time runs out or the server restarts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-restart-" });
    const stored = new Map<string, Uint8Array>();
    yield* withService(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer(
            {
              threadId,
              turnItemId,
              answer: { type: "save", secret: "synthetic-browser-password" },
            },
            principal,
          );
          assert.include(dispatched.at(-1) as object, { secretStatus: "saved" });
          yield* TestClock.adjust("2 minutes");
          assert.include(dispatched.at(-1) as object, {
            secretStatus: "cancelled",
            secretEnd: "expired",
          });
        }),
      { stored, browserUse },
    );
    for (const name of stored.keys())
      if (name !== "secret-request-salt")
        yield* fs.writeFileString(path.join(directory, `${name}.bin`), "");
    const closed = yield* withService(({ dispatched }) => Effect.succeed([...dispatched]), {
      stored,
      directory,
      initialStatus: "saved",
      browserUse,
    });
    assert.lengthOf(closed, 1);
    assert.include(closed[0] as object, { secretStatus: "cancelled", secretEnd: "revoked" });
  }).pipe(Effect.provide(NodeServices.layer)),
);

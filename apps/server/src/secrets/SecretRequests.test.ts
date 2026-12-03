import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSessionId,
  McpServerName,
  EnvironmentId,
  type BrowserCredentialBinding,
  ProviderInstanceId,
  OrchestratorMcpRequestSecretInput,
  ProjectId,
  type OrchestrationV2ServerCommand,
  SecretProviderId,
  SecretProviderKind,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import { makeSecretProviderDefinitionRegistry } from "@t3tools/secret-provider-core/shared/definition";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SecretRequests from "./SecretRequests.ts";
import * as ApprovedSecretUse from "./ApprovedSecretUse.ts";
import * as BrowserCredentialTargets from "../preview/BrowserCredentialTargets.ts";
import * as Catalog from "./SecretProviderCatalog.ts";
import * as Settings from "../serverSettings.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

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
const decodeSecretInput = Schema.decodeUnknownEffect(OrchestratorMcpRequestSecretInput);
const decodeSecretInputExit = Schema.decodeUnknownExit(OrchestratorMcpRequestSecretInput);

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
/** Reads `fake://` references from `values` while unlocked, as a password manager would. */
const fakeVault = (interactive = false) => {
  const state = {
    unlocked: true,
    reads: 0,
    interactiveReads: 0,
    values: new Map([["fake://github/token", "ghp_from_vault"]]),
    beforeRead: Effect.void,
  };
  const read = (references: ReadonlyArray<string>, interaction: boolean) =>
    Effect.gen(function* () {
      if (interaction) state.interactiveReads += 1;
      else state.reads += 1;
      yield* state.beforeRead;
      return references.map((reference) =>
        state.unlocked ? state.values.get(reference) : undefined,
      );
    });
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      ...(interactive ? { capabilities: ["interactiveRead"] as const } : {}),
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) => read(references, false),
    ...(interactive
      ? {
          readWithInteraction: (_config: {}, references: ReadonlyArray<string>) =>
            read(references, true),
        }
      : {}),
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
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly directory?: string;
    readonly runStatus?: string;
    readonly removeFails?: boolean;
    readonly closedFirst?: boolean;
    readonly failedRecords?: number;
    readonly vault?: ReturnType<typeof fakeVault>;
    readonly stored?: Map<string, Uint8Array>;
    readonly initialStatus?: "pending" | "saved";
    readonly afterCreate?: Effect.Effect<void>;
    readonly browserUse?: BrowserCredentialBinding;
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
      Layer.mock(BrowserCredentialTargets.BrowserCredentialTargets)({
        validateRequest: (binding, requestId) =>
          Effect.sync(() => {
            assert.deepEqual(binding, options.browserUse);
            assert.equal(requestId, turnItemId);
          }),
      }),
      NodeCrypto.layer,
      NodeServices.layer,
      ThreadCommandExecutor.layer,
      Settings.layerTest({
        secretProviders: { [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } },
      }),
      Layer.succeed(Catalog.SecretProviderCatalog, {
        drivers: [vaultProvider.driver],
        definitions: makeSecretProviderDefinitionRegistry([vaultProvider.driver.definition]),
        descriptors: [],
        isAvailable: (kind) => kind === FAKE_KIND,
      }),
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "t3_test_session",
        legacyCookieName: "t3_test_session_legacy",
        listActive: () =>
          Effect.succeed([
            {
              ...principal,
              expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
            },
          ] as never),
        awaitInvalidation: () => Effect.never,
      }),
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
              : Effect.sync(() => void stored.set(name, value)).pipe(
                  Effect.andThen(options.afterCreate ?? Effect.void),
                ),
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
      Layer.mock(ThreadManagementService.ThreadManagementService)({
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
                  providerSessionId: caller.providerSessionId,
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
            if (options.closedFirst && command.type === "secret_request.record") {
              secretStatus = "cancelled";
            } else if (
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
          Layer.provide(layerDependencies),
        ),
      ),
    );
  });

const approvedDestination = {
  kind: "mcp-server",
  projectId: null,
  name: McpServerName.make("approved-integration"),
  target: "https://integration.example.test/mcp",
} as const;
const fileDestination = (threadId: ThreadId, turnItemId: TurnItemId) =>
  ({ kind: "secret-file", threadId, turnItemId }) as const;

const consumeApproved = (
  service: SecretRequests.SecretRequests["Service"],
  input: Parameters<SecretRequests.SecretRequests["Service"]["consume"]>[0] & {
    readonly browserUse?: BrowserCredentialBinding;
  },
) =>
  service.withConsumed(
    [
      {
        ...input,
        destination:
          input.browserUse === undefined
            ? approvedDestination
            : { kind: "browser-field", binding: input.browserUse },
      },
    ],
    (values, validate) => validate.pipe(Effect.as(values[0]!)),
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

it.effect("a reference approval stores metadata and reads once at its live consumer", () => {
  const provider = fakeVault();
  return withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        yield* service.answer(
          {
            threadId,
            turnItemId,
            answer: {
              type: "reference",
              reference: { provider: vault, reference: "fake://github/token" },
            },
          },
          principal,
        );
        assert.equal(provider.state.reads, 0);
        assert.include(dispatched[0] as object, { secretStatus: "saved" });
        assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_from_vault")));
        assert.notInclude(JSON.stringify(dispatched), "fake://");
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(
          (yield* service.consume({ ref, projectId, caller }).pipe(Effect.flip)).reason,
          "ref_unavailable",
        );
        assert.equal(yield* consumeApproved(service, { ref, projectId, caller }), "ghp_from_vault");
        assert.equal(provider.state.reads, 1);
        const again = yield* consumeApproved(service, { ref, projectId, caller }).pipe(Effect.flip);
        assert.equal(again.reason, "ref_unavailable");
        assert.equal(provider.state.reads, 1);
        assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_from_vault")));
      }),
    { vault: provider },
  );
});

it.effect(
  "using a saved secret closes its card with the reason, so the user knows it is spent",
  () =>
    withService(({ service, dispatched }) =>
      Effect.gen(function* () {
        yield* service.answer(
          { threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } },
          principal,
        );
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
        const closed = dispatched.filter(
          (command) => command.type === "secret_request.record" && command.secretEnd !== undefined,
        );
        assert.lengthOf(closed, 1);
        assert.include(closed[0] as object, { secretStatus: "cancelled", secretEnd: "used" });
        // The card's own fields survive, so the row keeps its label.
        assert.include(closed[0] as object, { label: "GitHub token", turnItemId });
      }),
    ),
);

it.effect("an expired saved secret closes its card as expired", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer(
        { threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } },
        principal,
      );
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      yield* TestClock.adjust("25 hours");
      const expired = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.equal(expired.reason, "ref_expired");
      const closed = dispatched.filter(
        (command) => command.type === "secret_request.record" && command.secretEnd !== undefined,
      );
      assert.lengthOf(closed, 1);
      assert.include(closed[0] as object, { secretStatus: "cancelled", secretEnd: "expired" });
    }),
  ),
);

it.effect("a lock after approval fails at consumption and unlocking cannot replay that use", () => {
  const provider = fakeVault();
  return withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer(
          {
            threadId,
            turnItemId,
            answer: {
              type: "reference",
              reference: { provider: vault, reference: "fake://github/token" },
            },
          },
          principal,
        );
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        provider.state.unlocked = false;
        const locked = yield* consumeApproved(service, { ref, projectId, caller }).pipe(
          Effect.flip,
        );
        assert.equal(locked.reason, "reference_unreadable");
        provider.state.unlocked = true;
        const replay = yield* consumeApproved(service, { ref, projectId, caller }).pipe(
          Effect.flip,
        );
        assert.equal(replay.reason, "ref_unavailable");
        assert.equal(provider.state.reads, 1);
        assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_from_vault")));
      }),
    { vault: provider },
  );
});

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

it.effect(
  "reference approval requires the trusted grantor and consumption requires the exact caller",
  () =>
    withService(({ service, stored }) =>
      Effect.gen(function* () {
        const input = {
          threadId,
          turnItemId,
          answer: {
            type: "reference" as const,
            reference: { provider: vault, reference: "fake://github/token" },
          },
        };
        assert.equal(
          (yield* service.answer(input).pipe(Effect.flip)).reason,
          "reference_unreadable",
        );
        assert.deepEqual(valuesOf(stored), []);
        yield* service.answer(input, principal);
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        for (const other of [
          undefined,
          { ...caller, threadId: ThreadId.make("other-thread") },
          { ...caller, providerSessionId: "other-session" },
          { ...caller, providerInstanceId: ProviderInstanceId.make("other-instance") },
        ]) {
          assert.equal(
            (yield* consumeApproved(service, { ref, projectId, caller: other }).pipe(Effect.flip))
              .reason,
            "ref_unavailable",
          );
        }
        assert.equal(yield* consumeApproved(service, { ref, projectId, caller }), "ghp_from_vault");
      }),
    ),
);

it.effect("a reference-derived file cannot replay its approval, including after host restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "approved-secret-file-" });
    const stored = new Map<string, Uint8Array>();
    const file = yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer(
            {
              threadId,
              turnItemId,
              answer: {
                type: "reference",
                reference: { provider: vault, reference: "fake://github/token" },
              },
            },
            principal,
          );
          const file = singleFile(
            yield* service.saveToFile({
              threadId,
              turnItemId,
              caller,
              destination: fileDestination(threadId, turnItemId),
            }),
          );
          assert.equal(yield* fs.readFileString(file), "ghp_from_vault");
          const replay = yield* service
            .saveToFile({
              threadId,
              turnItemId,
              caller,
              destination: fileDestination(threadId, turnItemId),
            })
            .pipe(Effect.flip);
          assert.equal(replay.reason, "ref_unavailable");
          return file;
        }),
      { directory, delivery: "file", stored },
    );
    assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_from_vault")));
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const stale = yield* service
            .saveToFile({
              threadId,
              turnItemId,
              caller,
              destination: fileDestination(threadId, turnItemId),
            })
            .pipe(Effect.flip);
          assert.equal(stale.reason, "ref_unavailable");
        }),
      { directory, delivery: "file", stored, initialStatus: "saved" },
    );
    const storedKey = [...stored.keys()].find((name) => name !== "secret-request-salt")!;
    stored.set(
      storedKey,
      new TextEncoder().encode('{"projectId":"project-1","approvalId":7,"savedAt":0}'),
    );
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const malformed = yield* service
            .saveToFile({
              threadId,
              turnItemId,
              caller,
              destination: fileDestination(threadId, turnItemId),
            })
            .pipe(Effect.flip);
          assert.equal(malformed.reason, "ref_unavailable");
        }),
      { directory, delivery: "file", stored, initialStatus: "saved" },
    );
    assert.equal(yield* fs.readFileString(file), "ghp_from_vault");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("two concurrent uses of one ref hand the value out once", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const results = yield* Effect.forEach(
        [service.consume({ ref, projectId }), service.consume({ ref, projectId })],
        Effect.result,
        { concurrency: "unbounded" },
      );
      assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
    }),
  ),
);

it.effect("a save that loses to the card closing deletes the value and says so", () =>
  withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(error.reason, "agent_stopped");
        assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      }),
    { closedFirst: true },
  ),
);

it.effect("a save whose record failed can be saved again", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const failed = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(failed.reason, "record_failed");
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { failedRecords: 1 },
  ),
);

it.effect("an external approval can retry when recording its answer failed", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const approve = service.answer(
          {
            threadId,
            turnItemId,
            answer: {
              type: "reference",
              reference: { provider: vault, reference: "fake://github/token" },
            },
          },
          principal,
        );
        assert.equal((yield* approve.pipe(Effect.flip)).reason, "record_failed");
        assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
        yield* approve;
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(yield* consumeApproved(service, { ref, projectId, caller }), "ghp_from_vault");
      }),
    { failedRecords: 1 },
  ),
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

it.effect("a used value that cannot be deleted is not handed out", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        const failed = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
        assert.include(failed.message, "Could not use");
      }),
    { removeFails: true },
  ),
);

const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;

it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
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
              destination: fileDestination(threadId, turnItemId),
            }),
          );
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          assert.deepEqual(valuesOf(stored), []);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.deepEqual(
            yield* service.saveToFile({
              threadId,
              turnItemId,
              destination: fileDestination(threadId, turnItemId),
            }),
            { file },
          );
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory },
    );

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory });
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
          ]);
          assert.notInclude(JSON.stringify(dispatched), "hunter2");
          const saved = yield* service.saveToFile({
            threadId,
            turnItemId,
            destination: fileDestination(threadId, turnItemId),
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
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("two racing answers to a fields card never mix their values", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const answer = (who: string) =>
            service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", values: { email: `${who}@acme.dev`, password: `${who}-pw` } },
            });
          const results = yield* Effect.forEach([answer("a"), answer("b")], Effect.result, {
            concurrency: "unbounded",
          });
          assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
          const saved = yield* service.saveToFile({
            threadId,
            turnItemId,
            destination: fileDestination(threadId, turnItemId),
          });
          const files = "files" in saved ? saved.files : {};
          const email = yield* fs.readFileString(files.email ?? "");
          const password = yield* fs.readFileString(files.password ?? "");
          assert.equal(password, `${email.split("@")[0]}-pw`);
        }),
      {
        delivery: "file",
        directory,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields answer interrupted between two values keeps neither", () =>
  Effect.gen(function* () {
    const firstStored = yield* Deferred.make<void>();
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          const fiber = yield* service
            .answer({
              threadId,
              turnItemId,
              answer: { type: "save", values: { email: "a@acme.dev", password: "a-pw" } },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(firstStored);
          yield* Fiber.interrupt(fiber);
          assert.deepEqual(valuesOf(stored), []);
        }),
      {
        afterCreate: Deferred.succeed(firstStored, undefined).pipe(Effect.andThen(Effect.never)),
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }),
);

it.effect("a failed file write keeps the value, so the request can retry", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token" },
          });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          const name = ref.slice("secret-ref:".length);
          // A non-empty directory where the partial file goes makes the write fail.
          const partial = path.join(directory, "files", `${name}.partial`);
          yield* fs.makeDirectory(path.join(partial, "block"), { recursive: true });
          const failed = yield* service
            .saveToFile({
              threadId,
              turnItemId,
              destination: fileDestination(threadId, turnItemId),
            })
            .pipe(Effect.flip);
          assert.equal(failed.reason, "store_failed");
          yield* fs.remove(partial, { recursive: true });
          const file = singleFile(
            yield* service.saveToFile({
              threadId,
              turnItemId,
              destination: fileDestination(threadId, turnItemId),
            }),
          );
          assert.equal(yield* fs.readFileString(file), "cf_token");
        }),
      { delivery: "file", directory },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a file is not delivered while its stored copy cannot be removed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token" },
          });
          const first = yield* service
            .saveToFile({
              threadId,
              turnItemId,
              destination: fileDestination(threadId, turnItemId),
            })
            .pipe(Effect.flip);
          assert.equal(first.reason, "consume_failed");
          // A retry finds the file but still will not hand it out until the removal works.
          const retried = yield* service
            .saveToFile({
              threadId,
              turnItemId,
              destination: fileDestination(threadId, turnItemId),
            })
            .pipe(Effect.flip);
          assert.equal(retried.reason, "consume_failed");
        }),
      { delivery: "file", directory, removeFails: true },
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
      const refused = yield* service
        .saveToFile({ threadId, turnItemId, destination: fileDestination(threadId, turnItemId) })
        .pipe(Effect.flip);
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
          const file = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-1",
            value: pasted,
          });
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
          // A retry with the same key gets the same file, unchanged even if the value differs.
          assert.equal(
            yield* service.savePasted({
              threadId,
              requestNamespace: "session-a",
              requestKey: "key-1",
              value: "other",
            }),
            file,
          );
          assert.equal(yield* fs.readFileString(file), pasted);
          // Another key, or the same key from another provider session, gets its own file.
          const other = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-2",
            value: "x",
          });
          assert.notEqual(other, file);
          const otherSession = yield* service.savePasted({
            threadId,
            requestNamespace: "session-b",
            requestKey: "key-1",
            value: "y",
          });
          assert.notEqual(otherSession, file);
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

it.effect("a pasted secret keeps its exact bytes from the tool input to the file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const pasted = "  pa ss\tword\t ";
    const input = yield* decodeSecretInput({
      label: "Staging password",
      reason: "Signs in the QA account.",
      value: pasted,
    });
    assert.equal(input.value, pasted);
    const empty = decodeSecretInputExit({
      label: "Staging password",
      reason: "Signs in the QA account.",
      value: "",
    });
    assert.isTrue(Exit.isFailure(empty));
    for (const url of ["https://?state=x", "javascript:alert(1)"]) {
      assert.isTrue(
        Exit.isFailure(decodeSecretInputExit({ label: "Code", reason: "Sign in.", url })),
        url,
      );
    }
    const file = yield* withService(
      ({ service }) =>
        service.savePasted({
          threadId,
          requestNamespace: "session-a",
          requestKey: "key-1",
          value: input.value!,
        }),
      { directory },
    );
    assert.equal(yield* fs.readFileString(file), pasted);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a pasted secret is refused without a secrets directory", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const failed = yield* service
        .savePasted({ threadId, requestNamespace: "session-a", requestKey: "key-1", value: "4829" })
        .pipe(Effect.flip);
      assert.equal(failed.reason, "store_failed");
    }),
  ),
);

it.effect("a stalled external vault read does not hold the typed-reference consume lock", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const provider = fakeVault();
    provider.state.beforeRead = Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          yield* service.answer(
            {
              threadId,
              turnItemId,
              answer: {
                type: "reference",
                reference: { provider: vault, reference: "fake://github/token" },
              },
            },
            principal,
          );
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          const pending = yield* consumeApproved(service, { ref, projectId, caller }).pipe(
            Effect.forkChild,
          );
          yield* Deferred.await(entered);
          const typedRef = SecretRef.make("secret-ref:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
          stored.set(
            "secret-request-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            new TextEncoder().encode(
              '{"projectId":"project-1","value":"independent-typed-value","savedAt":0}',
            ),
          );
          assert.equal(
            yield* service.consume({ ref: typedRef, projectId }),
            "independent-typed-value",
          );
          yield* Deferred.succeed(release, undefined);
          assert.equal(yield* Fiber.join(pending), "ghp_from_vault");
        }),
      { vault: provider },
    );
  }),
);

it.effect("a repeated reference in one sink is claimed once and preserves input order", () => {
  const provider = fakeVault();
  return withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer(
          {
            threadId,
            turnItemId,
            answer: {
              type: "reference",
              reference: { provider: vault, reference: "fake://github/token" },
            },
          },
          principal,
        );
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        const inputs = [
          { ref, projectId, caller, destination: approvedDestination },
          { ref, projectId, caller, destination: approvedDestination },
        ];
        const values = yield* service.withConsumed(inputs, (values, validate) =>
          validate.pipe(Effect.as(values)),
        );
        assert.deepEqual(values, ["ghp_from_vault", "ghp_from_vault"]);
        assert.equal(provider.state.reads, 1);
        assert.equal(
          (yield* consumeApproved(service, inputs[0]!).pipe(Effect.flip)).reason,
          "ref_unavailable",
        );
      }),
    { vault: provider },
  );
});

it.effect("native vault interaction requires an explicit answer for that one use", () =>
  Effect.forEach([false, true], (allowInteraction) => {
    const provider = fakeVault(true);
    return withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer(
            {
              threadId,
              turnItemId,
              answer: {
                type: "reference",
                reference: { provider: vault, reference: "fake://github/token" },
                ...(allowInteraction ? { allowInteraction: true } : {}),
              },
            },
            principal,
          );
          assert.equal(provider.state.reads + provider.state.interactiveReads, 0);
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(
            yield* consumeApproved(service, { ref, projectId, caller, browserUse }),
            "ghp_from_vault",
          );
          assert.equal(provider.state.reads, allowInteraction ? 0 : 1);
          assert.equal(provider.state.interactiveReads, allowInteraction ? 1 : 0);
          assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_from_vault")));
          assert.notInclude(JSON.stringify(dispatched), "fake://github/token");
          assert.notInclude(JSON.stringify(dispatched), "allowInteraction");
        }),
      { vault: provider, browserUse },
    );
  }),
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
          (yield* service.consume({ ref, projectId, caller }).pipe(Effect.flip)).reason,
          "ref_unavailable",
        );
        assert.equal(
          (yield* service
            .saveToFile({
              threadId,
              turnItemId,
              caller,
              destination: fileDestination(threadId, turnItemId),
            })
            .pipe(Effect.flip)).reason,
          "not_a_file_request",
        );
        for (const destination of [
          undefined,
          { ...browserUse, origin: "https://other.example.test" },
          { ...browserUse, fieldId: "other-field" },
        ]) {
          assert.equal(
            (yield* consumeApproved(service, {
              ref,
              projectId,
              caller,
              ...(destination === undefined ? {} : { browserUse: destination }),
            }).pipe(Effect.flip)).reason,
            "ref_unavailable",
          );
        }
        let sinkCalled = false;
        assert.equal(
          (yield* service
            .withConsumed(
              [
                {
                  ref,
                  projectId,
                  caller,
                  browserUse,
                  destination: { kind: "browser-field", binding: browserUse },
                },
                {
                  ref,
                  projectId,
                  caller,
                  browserUse: { ...browserUse, formActionOrigin: "https://other.example.test" },
                  destination: { kind: "browser-field", binding: browserUse },
                },
              ],
              () =>
                Effect.sync(() => {
                  sinkCalled = true;
                }),
            )
            .pipe(Effect.flip)).reason,
          "ref_unavailable",
        );
        assert.isFalse(sinkCalled);
        assert.equal(
          yield* consumeApproved(service, { ref, projectId, caller, browserUse }),
          secret,
        );
        assert.equal(provider.state.reads, 0);
        assert.equal(
          (yield* consumeApproved(service, { ref, projectId, caller, browserUse }).pipe(
            Effect.flip,
          )).reason,
          "ref_unavailable",
        );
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
      assert.equal(
        (yield* consumeApproved(service, { ref, projectId, caller, browserUse }).pipe(Effect.flip))
          .reason,
        "ref_unavailable",
      );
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
          assert.equal(
            (yield* consumeApproved(service, { ref, projectId, caller, browserUse }).pipe(
              Effect.flip,
            )).reason,
            "ref_unavailable",
          );
        }),
      { stored, browserUse, initialStatus: "saved" },
    );
  }),
);

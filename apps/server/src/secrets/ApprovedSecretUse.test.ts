import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type BrowserCredentialBinding,
  McpServerName,
  type OrchestrationV2StoredEvent,
  ProjectId,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  SecretRef,
  SecretRequestError,
  ThreadId,
  TurnItemId,
  type ServerSettings,
} from "@t3tools/contracts";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import {
  defineSecretProvider,
  makeSecretProviderDefinitionRegistry,
} from "@t3tools/secret-provider-core/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../serverSettings.ts";
import * as Catalog from "./SecretProviderCatalog.ts";
import * as Approved from "./ApprovedSecretUse.ts";

const threadId = ThreadId.make("approval-thread");
const turnItemId = TurnItemId.make("approval-item");
const projectId = ProjectId.make("approval-project");
const instanceId = ProviderInstanceId.make("codex");
const vault = SecretProviderId.make("vault");
const kind = SecretProviderKind.make("test_vault");
const ref = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");
const caller = { threadId, providerInstanceId: instanceId, providerSessionId: "provider-session" };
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
  sessionId: AuthSessionId.make("grantor"),
  subject: "owner",
  method: "browser-session-cookie",
  scopes: [AuthOrchestrationOperateScope, AuthProvidersManageScope],
};
const input = {
  threadId,
  turnItemId,
  ref,
  reference: { provider: vault, reference: "test://token" },
  principal,
};

interface State {
  status: "pending" | "saved" | "cancelled";
  runStatus: "running" | "cancelled";
  nodeId: string;
  attemptId: string;
  label: string;
  activeSession: boolean;
  readable: boolean;
  blocked: boolean;
  reads: number;
  interactiveReads: number;
  value: string;
  readonly delivered: string[];
}

interface Harness {
  readonly service: typeof Approved.ApprovedSecretUse.Service;
  readonly state: State;
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly revoked: Deferred.Deferred<void>;
  readonly emit: (
    type:
      | "run.updated"
      | "thread.archived"
      | "thread.unarchived"
      | "provider-session.detached"
      | "turn-item.updated",
  ) => Effect.Effect<void>;
  readonly settings: typeof Settings.ServerSettingsService.Service;
  readonly approve: Effect.Effect<string, SecretRequestError>;
  readonly deliver: (approvalId: string) => Effect.Effect<string, SecretRequestError>;
  readonly changeAccount: (account: string) => Effect.Effect<void>;
  readonly replaceAccountSilently: (account: string) => Effect.Effect<void>;
}

const withBroker = <A, E, R>(
  body: (harness: Harness) => Effect.Effect<A, E, R>,
  options: {
    readonly realSettings?: boolean;
    readonly interactiveProvider?: boolean;
    readonly allowInteraction?: boolean;
    readonly browserUse?: BrowserCredentialBinding;
    readonly typedValue?: string;
    readonly principal?: AuthenticatedSession;
  } = {},
) =>
  Effect.gen(function* () {
    const state: State = {
      status: "pending",
      runStatus: "running",
      nodeId: "node",
      attemptId: "attempt",
      label: "API token",
      activeSession: true,
      readable: true,
      blocked: false,
      reads: 0,
      interactiveReads: 0,
      value: "synthetic-live-secret",
      delivered: [],
    };
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const revoked = yield* Deferred.make<void>();
    const events = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
    const history: OrchestrationV2StoredEvent[] = [];
    const changes = yield* PubSub.unbounded<ServerSettings>();
    let revision = 0;
    let archived = false;
    const run = () => ({
      id: "run",
      ordinal: 1,
      status: state.runStatus,
      rootNodeId: state.nodeId,
      activeAttemptId: state.attemptId,
      providerInstanceId: instanceId,
      providerThreadId: "provider-thread",
    });
    const emit: Harness["emit"] = (type) =>
      Effect.suspend(() => {
        if (type === "thread.archived") archived = true;
        if (type === "thread.unarchived") archived = false;
        const stored = {
          sequence: history.length + 1,
          commandId: null,
          event: {
            threadId,
            type,
            payload:
              type === "run.updated"
                ? run()
                : type === "turn-item.updated"
                  ? {
                      id: "interrupt-request",
                      type: "run_interrupt_request",
                      runId: "run",
                      nodeId: "node",
                    }
                  : type === "provider-session.detached"
                    ? { providerSessionId: caller.providerSessionId }
                    : { archivedAt: archived ? "2026-12-01T00:00:00Z" : null },
          },
        } as OrchestrationV2StoredEvent;
        history.push(stored);
        return PubSub.publish(events, stored).pipe(Effect.asVoid);
      });
    let current: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      secretProviders: { [vault]: { kind, label: "Vault", config: { account: "one" } } },
    };
    const definition = defineSecretProvider({
      kind,
      label: "Test vault",
      configSchema: Schema.Struct({ account: Schema.String }),
      capabilities: options.interactiveProvider ? ["interactiveRead"] : [],
      isReference: (reference) => reference === "test://token",
      referencePlaceholder: "test://token",
      invalidReferenceMessage: "Use a test token.",
    });
    const read = (interactive: boolean) =>
      Effect.gen(function* () {
        state.reads += 1;
        if (interactive) state.interactiveReads += 1;
        yield* Deferred.succeed(entered, undefined);
        if (state.blocked) yield* Deferred.await(release);
        return [state.readable ? state.value : undefined];
      });
    const driver = defineSecretProviderDriver({
      kind,
      definition,
      read: () => read(false),
      ...(options.interactiveProvider ? { readWithInteraction: () => read(true) } : {}),
    });
    const catalogLayer = Layer.succeed(Catalog.SecretProviderCatalog, {
      drivers: [driver],
      definitions: makeSecretProviderDefinitionRegistry([definition]),
      descriptors: [
        {
          kind,
          label: "Test vault",
          referencePlaceholder: "test://token",
          invalidReferenceMessage: "Use a test token.",
          configFields: [{ key: "account", label: "Account", required: true, maxLength: 100 }],
          available: true,
        },
      ],
      isAvailable: (candidate) => candidate === kind,
    });
    const settings = options.realSettings
      ? Settings.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provideMerge(
            Layer.fresh(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-approved-secret-settings-",
              }),
            ),
          ),
          Layer.provide(catalogLayer),
        )
      : Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.sync(() => current),
          getSecretUseSnapshot: () =>
            Effect.sync(() => ({ settings: current, revision: String(revision) })),
          subscribeChanges: PubSub.subscribe(changes).pipe(
            Effect.map((subscription) => Stream.fromSubscription(subscription)),
          ),
        });
    const dependencies = Layer.mergeAll(
      settings,
      catalogLayer,
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "t3-secret-test",
        legacyCookieName: undefined,
        listActive: () =>
          Effect.sync(() =>
            state.activeSession
              ? ([
                  {
                    ...principal,
                    expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
                  },
                ] as never)
              : [],
          ),
        awaitInvalidation: () => Deferred.await(revoked),
      }),
      Layer.mock(Threads.ThreadManagementService)({
        getThreadEventSequence: () => Effect.sync(() => history.length),
        streamStoredEventsFrom: ({ afterSequence = 0 } = {}) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(events);
              const highWater = history.length;
              return Stream.fromIterable(
                history.filter(
                  (stored) => stored.sequence > afterSequence && stored.sequence <= highWater,
                ),
              ).pipe(
                Stream.concat(
                  Stream.fromSubscription(subscription).pipe(
                    Stream.filter((stored) => stored.sequence > Math.max(afterSequence, highWater)),
                  ),
                ),
              );
            }),
          ),
        getThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                thread: {
                  id: threadId,
                  projectId,
                  archivedAt: archived ? "2026-12-01T00:00:00Z" : null,
                  deletedAt: null,
                },
                runs: [run()],
                providerThreads: [
                  {
                    id: "provider-thread",
                    providerInstanceId: instanceId,
                    providerSessionId: caller.providerSessionId,
                    status: "active",
                  },
                ],
                turnItems: [
                  {
                    id: turnItemId,
                    type: "secret_request",
                    threadId,
                    runId: "run",
                    nodeId: "node",
                    secretStatus: state.status,
                    label: state.label,
                    reason: "Configure an integration.",
                    ...(options.browserUse === undefined ? {} : { browserUse: options.browserUse }),
                  },
                  ...history.flatMap(({ event }) =>
                    event.type === "turn-item.updated" ? [event.payload] : [],
                  ),
                ],
              }) as never,
          ),
      }),
    );
    return yield* Effect.gen(function* () {
      const service = yield* Approved.ApprovedSecretUse;
      const settingsService = yield* Settings.ServerSettingsService;
      if (options.realSettings)
        yield* settingsService.updateSettings({
          secretProviders: current.secretProviders,
        });
      const approve = Effect.gen(function* () {
        let id = "";
        yield* service.approve(
          {
            threadId,
            turnItemId,
            ref,
            principal: options.principal ?? principal,
            ...(options.typedValue === undefined
              ? {
                  reference: input.reference,
                  ...(options.allowInteraction === true ? { allowInteraction: true } : {}),
                }
              : { value: options.typedValue }),
          },
          (approvalId) =>
            Effect.sync(() => {
              id = approvalId;
              state.status = "saved";
            }),
        );
        return id;
      });
      const deliver = (approvalId: string) =>
        service.deliver(
          {
            approvalId,
            ref,
            projectId,
            delivery: "secretRef",
            caller,
            ...(options.browserUse === undefined ? {} : { browserUse: options.browserUse }),
          },
          (value) =>
            Effect.sync(() => {
              state.delivered.push(value);
              return "delivered";
            }),
        );
      return yield* body({
        service,
        state,
        entered,
        release,
        revoked,
        emit,
        settings: settingsService,
        approve,
        deliver,
        replaceAccountSilently: (account) =>
          Effect.sync(() => {
            revision += 1;
            current = {
              ...current,
              secretProviders: { [vault]: { kind, label: "Vault", config: { account } } },
            };
          }),
        changeAccount: (account) =>
          Effect.suspend(() => {
            revision += 1;
            current = {
              ...current,
              secretProviders: { [vault]: { kind, label: "Vault", config: { account } } },
            };
            return PubSub.publish(changes, current).pipe(Effect.asVoid);
          }),
      });
    }).pipe(Effect.provide(Approved.layer.pipe(Layer.provideMerge(dependencies))));
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

it.effect("approval reads no value; exactly one live consumption reaches the privileged sink", () =>
  withBroker(({ approve, deliver, state }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      assert.equal(state.reads, 0);
      state.value = "rotated-after-approval";
      assert.equal(yield* deliver(id), "delivered");
      assert.deepEqual(state.delivered, ["rotated-after-approval"]);
      assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
      assert.equal(state.reads, 1);
    }),
  ),
);

it.effect("simultaneous consumers claim once before asynchronous vault work", () =>
  withBroker(({ approve, deliver, state, entered, release }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      state.blocked = true;
      const first = yield* deliver(id).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
      yield* Deferred.succeed(release, undefined);
      assert.equal(yield* Fiber.join(first), "delivered");
      assert.equal(state.reads, 1);
      assert.equal(state.delivered.length, 1);
    }),
  ),
);

it.effect("Stop interrupts an in-flight vault read before any sink receives plaintext", () =>
  withBroker(({ approve, deliver, state, entered, emit }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      state.blocked = true;
      const pending = yield* deliver(id).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      state.runStatus = "cancelled";
      yield* emit("run.updated");
      const result = yield* Fiber.join(pending).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.deepEqual(state.delivered, []);
      assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
    }),
  ),
);

it.effect("a durable Stop request revokes access before the provider reports a terminal run", () =>
  Effect.forEach(["before-approval", "idle", "reading"] as const, (phase) =>
    withBroker(({ approve, deliver, state, entered, emit }) =>
      Effect.gen(function* () {
        if (phase === "before-approval") {
          yield* emit("turn-item.updated");
          assert.equal((yield* approve.pipe(Effect.flip)).reason, "agent_stopped");
          assert.equal(state.reads, 0);
          return;
        }
        const id = yield* approve;
        if (phase === "idle") {
          yield* emit("turn-item.updated");
          assert.equal((yield* deliver(id).pipe(Effect.result))._tag, "Failure");
          assert.equal(state.reads, 0);
        } else {
          state.blocked = true;
          const pending = yield* deliver(id).pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* emit("turn-item.updated");
          assert.equal((yield* Fiber.join(pending).pipe(Effect.result))._tag, "Failure");
        }
        assert.equal(state.runStatus, "running");
        assert.deepEqual(state.delivered, []);
      }),
    ),
  ),
);

it.effect("grantor revocation interrupts the read and denies later reuse", () =>
  withBroker(({ approve, deliver, state, entered, revoked }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      state.blocked = true;
      const pending = yield* deliver(id).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      state.activeSession = false;
      yield* Deferred.succeed(revoked, undefined);
      assert.equal((yield* Fiber.join(pending).pipe(Effect.result))._tag, "Failure");
      assert.deepEqual(state.delivered, []);
      assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
    }),
  ),
);

it.effect("cancelling consumption burns the claim without delivering or enabling replay", () =>
  withBroker(({ approve, deliver, state, entered }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      state.blocked = true;
      const pending = yield* deliver(id).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(pending);
      assert.deepEqual(state.delivered, []);
      assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
    }),
  ),
);

it.effect("expired approval cannot read the vault", () =>
  withBroker(({ approve, deliver, state }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      yield* TestClock.adjust("3 minutes");
      assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_expired");
      assert.equal(state.reads, 0);
    }),
  ),
);

it.effect(
  "a changed request, superseded attempt, or revoked grantor invalidates idle approval",
  () =>
    Effect.forEach(["descriptor", "attempt", "session"] as const, (change) =>
      withBroker(({ approve, deliver, state }) =>
        Effect.gen(function* () {
          const id = yield* approve;
          if (change === "descriptor") state.label = "A different purpose";
          if (change === "attempt") state.attemptId = "replacement";
          if (change === "session") state.activeSession = false;
          assert.equal((yield* deliver(id).pipe(Effect.result))._tag, "Failure");
          assert.equal(state.reads, 0);
          assert.deepEqual(state.delivered, []);
        }),
      ),
    ),
);

it.effect("a provider configuration change interrupts an in-flight read", () =>
  withBroker(({ approve, deliver, state, entered, changeAccount }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      state.blocked = true;
      const pending = yield* deliver(id).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* changeAccount("another-account");
      assert.equal((yield* Fiber.join(pending).pipe(Effect.result))._tag, "Failure");
      assert.deepEqual(state.delivered, []);
      yield* changeAccount("one");
      assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
    }),
  ),
);

it.effect("an uncertain sink failure cannot hand the value to a second consumer", () =>
  withBroker(({ service, approve, deliver, state }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      let attempts = 0;
      const failed = yield* service
        .deliver({ approvalId: id, ref, projectId, delivery: "secretRef", caller }, () =>
          Effect.sync(() => {
            attempts += 1;
          }).pipe(Effect.andThen(Effect.fail(new SecretRequestError({ reason: "store_failed" })))),
        )
        .pipe(Effect.result);
      assert.equal(failed._tag, "Failure");
      assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
      assert.equal(attempts, 1);
      assert.equal(state.reads, 1);
    }),
  ),
);

it.effect(
  "a caller awakened by saved status waits for approval checks, and failed approval refuses it",
  () =>
    Effect.forEach([false, true], (failPersistence) =>
      withBroker(({ service, state, deliver }) =>
        Effect.gen(function* () {
          const saved = yield* Deferred.make<string>();
          const finish = yield* Deferred.make<void>();
          const approval = yield* service
            .approve(input, (id) =>
              Effect.gen(function* () {
                state.status = "saved";
                yield* Deferred.succeed(saved, id);
                yield* Deferred.await(finish);
                if (failPersistence)
                  return yield* new SecretRequestError({ reason: "record_failed" });
              }),
            )
            .pipe(Effect.forkChild);
          const id = yield* Deferred.await(saved);
          const delivery = yield* deliver(id).pipe(Effect.forkChild);
          yield* TestClock.adjust("0 millis");
          assert.isUndefined(delivery.pollUnsafe());
          assert.equal(state.reads, 0);
          yield* Deferred.succeed(finish, undefined);
          const approved = yield* Fiber.join(approval).pipe(Effect.result);
          const delivered = yield* Fiber.join(delivery).pipe(Effect.result);
          assert.equal(approved._tag, failPersistence ? "Failure" : "Success");
          assert.equal(delivered._tag, failPersistence ? "Failure" : "Success");
          assert.equal(state.reads, failPersistence ? 0 : 1);
        }),
      ),
    ),
);

it.effect(
  "config replacement followed by restoration cannot reuse approval before notifications arrive",
  () =>
    withBroker(({ approve, deliver, state, replaceAccountSilently }) =>
      Effect.gen(function* () {
        const id = yield* approve;
        yield* replaceAccountSilently("another-account");
        yield* replaceAccountSilently("one");
        assert.equal((yield* deliver(id).pipe(Effect.result))._tag, "Failure");
        assert.equal(state.reads, 0);
        assert.deepEqual(state.delivered, []);
      }),
    ),
);

it.effect("approval requires both live scopes and delivery cannot change the approved sink", () =>
  withBroker(({ service, approve, deliver, state }) =>
    Effect.gen(function* () {
      for (const scopes of [[AuthOrchestrationOperateScope], [AuthProvidersManageScope]] as const) {
        const denied = yield* service
          .approve({ ...input, principal: { ...principal, scopes } }, () =>
            Effect.die("an unauthorized approval reached persistence"),
          )
          .pipe(Effect.flip);
        assert.equal(denied.reason, "ref_unavailable");
      }
      const id = yield* approve;
      const wrongSink = yield* service
        .deliver({ approvalId: id, ref, projectId, delivery: "file", caller }, () =>
          Effect.die("an unapproved sink received the value"),
        )
        .pipe(Effect.flip);
      assert.equal(wrongSink.reason, "ref_unavailable");
      assert.equal(state.reads, 0);
      assert.equal(yield* deliver(id), "delivered");
    }),
  ),
);

it.effect("durable archive and unarchive revoke an idle approval before a fast vault read", () =>
  withBroker(({ approve, deliver, state, emit }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      yield* emit("thread.archived");
      yield* emit("thread.unarchived");
      assert.equal((yield* deliver(id).pipe(Effect.result))._tag, "Failure");
      assert.equal(state.reads, 0);
      assert.deepEqual(state.delivered, []);
    }),
  ),
);

it.effect("archive restoration and provider session detach interrupt live vault reads", () =>
  Effect.forEach(["archive", "detach"] as const, (change) =>
    withBroker(({ approve, deliver, state, entered, emit }) =>
      Effect.gen(function* () {
        const id = yield* approve;
        state.blocked = true;
        const pending = yield* deliver(id).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        if (change === "archive") {
          yield* emit("thread.archived");
          yield* emit("thread.unarchived");
        } else {
          yield* emit("provider-session.detached");
        }
        assert.equal((yield* Fiber.join(pending).pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(state.delivered, []);
      }),
    ),
  ),
);

it.effect(
  "an approved sink may persist MCP secrets through real Settings without invalidating itself",
  () =>
    withBroker(
      ({ service, approve, settings, state }) =>
        Effect.gen(function* () {
          const id = yield* approve;
          const name = McpServerName.make("approved-integration");
          const result = yield* service.deliver(
            { approvalId: id, ref, projectId, delivery: "secretRef", caller },
            (value, validate) =>
              validate.pipe(
                Effect.andThen(
                  settings.updateSettings({
                    mcpServers: {
                      [name]: {
                        enabled: true,
                        transport: {
                          type: "http",
                          url: "https://integration.example.test/mcp",
                          headers: [{ name: "Authorization", value, sensitive: true }],
                        },
                      },
                    },
                  }),
                ),
              ),
          );
          assert.equal(result.mcpServers[name]?.transport.type, "http");
          const transport = (yield* settings.getSettings).mcpServers[name]?.transport;
          assert.equal(
            transport?.type === "http" ? transport.headers[0]?.value : undefined,
            state.value,
          );
          assert.equal(state.reads, 1);
        }),
      { realSettings: true },
    ),
);

it.effect("real Settings account replacement and restoration revoke an idle approval", () =>
  withBroker(
    ({ approve, deliver, settings, state }) =>
      Effect.gen(function* () {
        const id = yield* approve;
        for (const account of ["two", "one"])
          yield* settings.updateSettings({
            secretProviders: { [vault]: { kind, label: "Vault", config: { account } } },
          });
        assert.equal((yield* deliver(id).pipe(Effect.result))._tag, "Failure");
        assert.equal(state.reads, 0);
      }),
    { realSettings: true },
  ),
);

it.effect("native prompts require the approving human's explicit per-request opt-in", () =>
  Effect.forEach([false, true], (allowInteraction) =>
    withBroker(
      ({ approve, deliver, state }) =>
        Effect.gen(function* () {
          const id = yield* approve;
          assert.equal(state.reads, 0);
          assert.equal(state.interactiveReads, 0);
          assert.equal(yield* deliver(id), "delivered");
          assert.equal(state.reads, 1);
          assert.equal(state.interactiveReads, allowInteraction ? 1 : 0);
        }),
      { interactiveProvider: true, allowInteraction },
    ),
  ),
);

it.effect("unsupported native-prompt consent fails before reading or persisting approval", () =>
  withBroker(
    ({ approve, state }) =>
      Effect.gen(function* () {
        assert.equal((yield* approve.pipe(Effect.flip)).reason, "reference_unreadable");
        assert.equal(state.status, "pending");
        assert.equal(state.reads, 0);
      }),
    { allowInteraction: true },
  ),
);

it.effect("revocation cancels an interactive read and burns its approval", () =>
  withBroker(
    ({ approve, deliver, state, entered, revoked }) =>
      Effect.gen(function* () {
        const id = yield* approve;
        state.blocked = true;
        const pending = yield* deliver(id).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        assert.equal(state.interactiveReads, 1);
        state.activeSession = false;
        yield* Deferred.succeed(revoked, undefined);
        assert.equal((yield* Fiber.join(pending).pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(state.delivered, []);
        assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
      }),
    { interactiveProvider: true, allowInteraction: true },
  ),
);

it.effect("typed browser approval authorizes one exact destination without external-vault scope", () =>
  withBroker(
    ({ service, approve, deliver, state }) =>
      Effect.gen(function* () {
        const id = yield* approve;
        for (const binding of [undefined, { ...browserUse, fieldId: "different-field" }]) {
          const denied = yield* service.deliver(
            {
              approvalId: id,
              ref,
              projectId,
              delivery: "secretRef",
              caller,
              ...(binding === undefined ? {} : { browserUse: binding }),
            },
            () => Effect.die("A different destination received the typed value"),
          ).pipe(Effect.flip);
          assert.equal(denied.reason, "ref_unavailable");
        }
        assert.equal(yield* deliver(id), "delivered");
        assert.deepEqual(state.delivered, ["synthetic-browser-password"]);
        assert.equal(state.reads, 0);
        assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
      }),
    {
      browserUse,
      typedValue: "synthetic-browser-password",
      principal: { ...principal, scopes: [AuthOrchestrationOperateScope] },
    },
  ),
);

it.effect("typed values cannot use the approval broker without an authoritative browser target", () =>
  withBroker(
    ({ approve, state }) =>
      Effect.gen(function* () {
        assert.equal((yield* approve.pipe(Effect.flip)).reason, "reference_unreadable");
        assert.deepEqual(state.delivered, []);
      }),
    { typedValue: "synthetic-browser-password" },
  ),
);

it.effect("typed browser approval cannot survive requester disable followed by restoration", () =>
  withBroker(
    ({ approve, deliver, settings, state }) =>
      Effect.gen(function* () {
        const id = yield* approve;
        for (const enabled of [false, true])
          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [instanceId]: { enabled } } },
            },
          });
        assert.equal((yield* deliver(id).pipe(Effect.result))._tag, "Failure");
        assert.equal(state.reads, 0);
        assert.deepEqual(state.delivered, []);
      }),
    { realSettings: true, browserUse, typedValue: "synthetic-browser-password" },
  ),
);

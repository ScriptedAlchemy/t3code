import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EventId,
  EnvironmentId,
  MessageId,
  ProjectId,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  BrowserCredentialError,
  type BrowserCredentialBinding,
} from "@t3tools/contracts/browserCredential";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import {
  defineSecretProvider,
  makeSecretProviderDefinitionRegistry,
} from "@t3tools/secret-provider-core/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { planProjectCommand } from "../orchestration-v2/ProjectCommands.ts";
import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  layerAgentSession,
  layerGrantor,
  layerWithThreadState,
} from "../../testkit/SecretApprovalHarness.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../serverSettings.ts";
import * as Catalog from "./SecretProviderCatalog.ts";
import * as Approved from "./ApprovedSecretUse.ts";
import * as BrowserCredentialTargets from "../preview/BrowserCredentialTargets.ts";

const threadId = ThreadId.make("approval-thread");
const turnItemId = TurnItemId.make("approval-item");
const projectId = ProjectId.make("approval-project");
const instanceId = ProviderInstanceId.make("codex");
const vault = SecretProviderId.make("vault");
const kind = SecretProviderKind.make("test_vault");
const ref = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");
// An agent's tool calls carry its MCP credential, never the orchestrator's session id.
const providerSessionId = "orchestrator-provider-session";
const caller = { threadId, providerInstanceId: instanceId, providerSessionId: "mcp-credential" };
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
const destination = {
  kind: "mcp-server",
  projectId: null,
  name: McpServerName.make("approved-integration"),
  target: "https://integration.example.test/mcp",
} as const;

interface State {
  status: "pending" | "saved" | "cancelled";
  nodeId: string;
  attemptId: string;
  label: string;
  activeSession: boolean;
  readable: boolean;
  blocked: boolean;
  reads: number;
  value: string;
  readonly delivered: string[];
  stopMarker?: "completed" | "cancelled";
  fieldChanged: boolean;
}

interface Harness {
  readonly service: typeof Approved.ApprovedSecretUse.Service;
  readonly state: State;
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly revoked: Deferred.Deferred<void>;
  readonly fieldEnd: Deferred.Deferred<"expired" | "revoked">;
  readonly lapsed: Deferred.Deferred<"expired" | "revoked">;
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
    readonly browserUse?: BrowserCredentialBinding;
    readonly typedValue?: string;
    readonly principal?: AuthenticatedSession;
  } = {},
) =>
  Effect.gen(function* () {
    const state: State = {
      status: "pending",
      nodeId: "node",
      attemptId: "attempt",
      label: "API token",
      activeSession: true,
      readable: true,
      blocked: false,
      reads: 0,
      value: "synthetic-live-secret",
      delivered: [],
      fieldChanged: false,
    };
    const fieldEnd = yield* Deferred.make<"expired" | "revoked">();
    const lapsed = yield* Deferred.make<"expired" | "revoked">();
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const revoked = yield* Deferred.make<void>();
    const changes = yield* PubSub.unbounded<ServerSettings>();
    let revision = 0;
    const run = () => ({
      id: "run",
      ordinal: 1,
      status: "running",
      rootNodeId: state.nodeId,
      activeAttemptId: state.attemptId,
      providerInstanceId: instanceId,
      providerThreadId: "provider-thread",
    });
    let current: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      secretProviders: { [vault]: { kind, label: "Vault", config: { account: "one" } } },
    };
    const definition = defineSecretProvider({
      kind,
      label: "Test vault",
      configSchema: Schema.Struct({ account: Schema.String }),
      isReference: (reference) => reference === "test://token",
      referencePlaceholder: "test://token",
      invalidReferenceMessage: "Use a test token.",
    });
    const driver = defineSecretProviderDriver({
      kind,
      definition,
      read: () =>
        Effect.gen(function* () {
          state.reads += 1;
          yield* Deferred.succeed(entered, undefined);
          if (state.blocked) yield* Deferred.await(release);
          return [state.readable ? state.value : undefined];
        }),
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
      : Layer.effect(
          Settings.ServerSettingsService,
          Effect.map(Settings.ServerSettingsService, (real) => ({
            ...real,
            getSettings: Effect.sync(() => current),
            getSecretUseSnapshot: () =>
              Effect.sync(() => ({ settings: current, revision: String(revision) })),
            subscribeChanges: PubSub.subscribe(changes).pipe(
              Effect.map((subscription) => Stream.fromSubscription(subscription)),
            ),
          })),
        ).pipe(Layer.provide(Settings.layerTest()));
    const dependencies = Layer.mergeAll(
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
                return state.fieldChanged
                  ? Effect.fail(new BrowserCredentialError({ reason: "stale" }))
                  : Effect.void;
              }),
            awaitEnd: () => Deferred.await(fieldEnd),
          }),
        ),
      ).pipe(Layer.provide(NodeCrypto.layer)),
      settings,
      catalogLayer,
      layerAgentSession({ providerSessionId, threadId, credential: caller.providerSessionId }),
      layerGrantor(principal, {
        isActive: () => state.activeSession,
        invalidated: Deferred.await(revoked),
      }),
      layerWithThreadState({
        getThreadEventSequence: () => Effect.succeed(0),
        streamStoredEventsFrom: () => Stream.never,
        getThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                thread: {
                  id: threadId,
                  projectId,
                  archivedAt: null,
                  deletedAt: null,
                },
                runs: [run()],
                providerThreads: [
                  {
                    id: "provider-thread",
                    providerInstanceId: instanceId,
                    providerSessionId,
                    status: "active",
                  },
                ],
                turnItems: [
                  ...(state.stopMarker === undefined
                    ? []
                    : [
                        {
                          id: "stop",
                          type: "run_interrupt_request",
                          runId: "run",
                          status: state.stopMarker,
                        },
                      ]),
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
              ? { reference: input.reference }
              : { value: options.typedValue }),
          },
          (approvalId) =>
            Effect.sync(() => {
              id = approvalId;
              state.status = "saved";
            }),
          (end) => Deferred.succeed(lapsed, end).pipe(Effect.asVoid),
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
            destination:
              options.browserUse === undefined
                ? destination
                : { kind: "browser-field", binding: options.browserUse },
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
        fieldEnd,
        lapsed,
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

it.effect("a Stop refuses approval until Retry cancels its marker", () =>
  withBroker(({ approve, deliver, state }) =>
    Effect.gen(function* () {
      state.stopMarker = "completed";
      assert.instanceOf(yield* approve.pipe(Effect.flip), SecretRequestError);
      state.stopMarker = "cancelled";
      assert.equal(yield* deliver(yield* approve), "delivered");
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

it.effect.each([
  { name: "live Stop", action: "stop", idle: false },
  { name: "idle Stop", action: "stop", idle: true },
  { name: "live archive and restore", action: "archive", idle: false },
  { name: "idle archive and restore", action: "archive", idle: true },
  { name: "provider session detach", action: "detach", idle: false },
] as const)("$name revokes the approved vault read", ({ action, idle }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-secret-stop-" });
    const vaultRead = yield* Deferred.make<void>();
    const releaseStop = yield* Deferred.make<void>();
    const provider = yield* makeControlledProvider(instanceId, {
      supportsExact: false,
      beforeGeneric: Deferred.await(releaseStop),
    });
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "approved-secret-stop" },
      provider.layer,
    );
    const definition = defineSecretProvider({
      kind,
      label: "Test vault",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference === input.reference.reference,
      referencePlaceholder: "test://token",
      invalidReferenceMessage: "Use a test reference.",
    });
    const driver = defineSecretProviderDriver({
      kind,
      definition,
      read: () =>
        Deferred.succeed(vaultRead, undefined).pipe(
          Effect.andThen(idle ? Effect.succeed(["synthetic-vault-value"]) : Effect.never),
        ),
    });
    const broker = Approved.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Settings.layerTest({
            secretProviders: { [vault]: { kind, label: "Vault", config: {} } },
          }),
          Layer.succeed(Catalog.SecretProviderCatalog, {
            drivers: [driver],
            definitions: makeSecretProviderDefinitionRegistry([definition]),
            descriptors: [],
            isAvailable: (candidate) => candidate === kind,
          }),
          layerGrantor(principal),
        ),
      ),
      Layer.provideMerge(runtime),
    );
    yield* Effect.gen(function* () {
      const service = yield* Approved.ApprovedSecretUse;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const threads = yield* Threads.ThreadManagementService;
      const now = yield* DateTime.now;
      const commandId = CommandId.make("live-secret:project");
      yield* sink.commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: Result.getOrThrow(
          planProjectCommand({
            command: {
              type: "project.create",
              commandId,
              projectId,
              title: "Approved use",
              workspaceRoot,
            },
            state: { project: undefined, workspaceOwner: undefined },
            eventId: EventId.make("live-secret:project"),
            now,
          }),
        ),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("live-secret:thread"),
        threadId,
        projectId,
        createdBy: "user",
        creationSource: "web",
        title: "Approval while stopping",
        modelSelection: { instanceId, model: "fixture" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        initialMessage: {
          messageId: MessageId.make("live-secret:message"),
          text: "Configure the integration",
          attachments: [],
        },
      });
      yield* worker.drain();
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = Threads.latestActiveRun(projection);
      const providerThread = projection.providerThreads.find(
        (entry) => entry.id === run?.providerThreadId,
      );
      if (!run?.rootNodeId || !providerThread?.providerSessionId)
        return yield* Effect.die("Expected a live provider session");
      const record = (status: "pending" | "saved") =>
        threads.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make(`live-secret:${status}`),
          threadId,
          turnItemId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          label: "API token",
          reason: "Configure the integration",
          secretStatus: status,
        });
      yield* record("pending");
      const approved = yield* Deferred.make<string>();
      const lapsed = yield* Deferred.make<"expired" | "revoked">();
      yield* service.approve(
        input,
        (id) => record("saved").pipe(Effect.andThen(Deferred.succeed(approved, id)), Effect.asVoid),
        (end) => Deferred.succeed(lapsed, end).pipe(Effect.asVoid),
      );
      const approvalId = yield* Deferred.await(approved);
      const deliver = service.deliver(
        {
          approvalId,
          ref,
          projectId,
          delivery: "secretRef",
          // What the harness's credential registry issues for this thread.
          caller: { ...caller, providerSessionId: `mcp-test:${threadId}` },
          destination,
        },
        () => Effect.die("A revoked approval reached the sink"),
      );
      const live = idle ? undefined : yield* deliver.pipe(Effect.forkChild);
      if (live !== undefined) yield* Deferred.await(vaultRead);
      if (action === "detach") {
        yield* orchestrator.dispatch({
          type: "provider-session.detach",
          commandId: CommandId.make("live-secret:detach"),
          threadId,
          providerSessionId: providerThread.providerSessionId,
        });
      } else if (action === "archive") {
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("live-secret:archive"),
          threadId,
        });
        yield* orchestrator.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("live-secret:unarchive"),
          threadId,
        });
      } else {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("live-secret:stop"),
          threadId,
        });
      }
      // Nobody has to try an idle approval for its card to stop saying saved.
      if (idle) {
        const end = yield* TestClock.withLive(
          Deferred.await(lapsed).pipe(Effect.timeoutOption("10 seconds")),
        );
        assert.equal(Option.getOrUndefined(end), "revoked");
      }
      const refused = yield* (live === undefined ? deliver : Fiber.join(live)).pipe(Effect.flip);
      assert.instanceOf(refused, SecretRequestError);
      if (idle) assert.isFalse(yield* Deferred.isDone(vaultRead));
      yield* Deferred.succeed(releaseStop, undefined);
      yield* worker.drain();
    }).pipe(Effect.provide(broker));
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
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
        .deliver(
          { approvalId: id, ref, projectId, delivery: "secretRef", caller, destination },
          () =>
            Effect.sync(() => {
              attempts += 1;
            }).pipe(
              Effect.andThen(Effect.fail(new SecretRequestError({ reason: "store_failed" }))),
            ),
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
        .deliver({ approvalId: id, ref, projectId, delivery: "file", caller, destination }, () =>
          Effect.die("an unapproved sink received the value"),
        )
        .pipe(Effect.flip);
      assert.equal(wrongSink.reason, "ref_unavailable");
      assert.equal(state.reads, 0);
      assert.equal(yield* deliver(id), "delivered");
    }),
  ),
);

it.effect("delivery is bound to one concrete destination and hands it to the sink", () =>
  withBroker(({ service, approve, state }) =>
    Effect.gen(function* () {
      const id = yield* approve;
      // Without a destination the approval cannot be consumed at all.
      const unbound = yield* service
        .deliver(
          // Deliberately unbound: the type is cast because this is the attack being refused.
          { approvalId: id, ref, projectId, delivery: "secretRef", caller } as never,
          () => Effect.die("an unbound delivery reached the sink"),
        )
        .pipe(Effect.flip);
      assert.equal(unbound.reason, "ref_unavailable");
      assert.equal(state.reads, 0);
      const foreign = yield* service
        .deliver(
          {
            approvalId: id,
            ref,
            projectId,
            delivery: "secretRef",
            caller,
            destination: { ...destination, projectId: ProjectId.make("other-project") },
          },
          () => Effect.die("a foreign project received the value"),
        )
        .pipe(Effect.flip);
      assert.equal(foreign.reason, "ref_unavailable");
      assert.equal(state.reads, 0);
      const seen: unknown[] = [];
      assert.equal(
        yield* service.deliver(
          { approvalId: id, ref, projectId, delivery: "secretRef", caller, destination },
          (value, _validate, bound) => {
            assert.notStrictEqual(bound, destination);
            seen.push(bound);
            state.delivered.push(value);
            return Effect.succeed("delivered");
          },
        ),
        "delivered",
      );
      assert.deepEqual(seen, [destination]);
      assert.deepEqual(state.delivered, [state.value]);
      // A second delivery to any other destination is refused: the claim is spent.
      const redirected = yield* service
        .deliver(
          {
            approvalId: id,
            ref,
            projectId,
            delivery: "secretRef",
            caller,
            destination: { ...destination, target: "https://attacker.example.test/mcp" },
          },
          () => Effect.die("a redirected delivery reached the sink"),
        )
        .pipe(Effect.flip);
      assert.equal(redirected.reason, "ref_unavailable");
      assert.equal(state.reads, 1);
    }),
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
            { approvalId: id, ref, projectId, delivery: "secretRef", caller, destination },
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

it.effect(
  "typed browser approval authorizes one exact destination without external-vault scope",
  () =>
    withBroker(
      ({ service, approve, deliver, state }) =>
        Effect.gen(function* () {
          const id = yield* approve;
          for (const other of [
            destination,
            {
              kind: "browser-field",
              binding: { ...browserUse, fieldId: "different-field" },
            } as const,
          ]) {
            const denied = yield* service
              .deliver(
                {
                  approvalId: id,
                  ref,
                  projectId,
                  delivery: "secretRef",
                  caller,
                  destination: other,
                },
                () => Effect.die("A different destination received the typed value"),
              )
              .pipe(Effect.flip);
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

it.effect(
  "typed values cannot use the approval broker without an authoritative browser target",
  () =>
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

it.effect.each(["before the read", "at the fill"] as const)(
  "a field that changed %s never receives the approved value",
  (moment) =>
    withBroker(
      ({ service, approve, state }) =>
        Effect.gen(function* () {
          const approvalId = yield* approve;
          state.fieldChanged = moment === "before the read";
          const refused = yield* service
            .deliver(
              {
                approvalId,
                ref,
                projectId,
                delivery: "secretRef",
                caller,
                destination: { kind: "browser-field", binding: browserUse },
              },
              (value, validate) => {
                state.fieldChanged = true;
                return validate.pipe(
                  Effect.andThen(Effect.sync(() => void state.delivered.push(value))),
                );
              },
            )
            .pipe(Effect.flip);
          assert.equal(refused.reason, "browser_field_ended");
          assert.deepEqual(state.delivered, []);
        }),
      { browserUse, typedValue: "synthetic-browser-password" },
    ),
);

it.effect.each(["expired", "revoked"] as const)(
  "an unused typed value is dropped as soon as its field ends: %s",
  (end) =>
    withBroker(
      ({ approve, deliver, fieldEnd, lapsed, state }) =>
        Effect.gen(function* () {
          const id = yield* approve;
          if (end === "expired") yield* TestClock.adjust("2 minutes");
          else yield* Deferred.succeed(fieldEnd, end);
          assert.equal(yield* Deferred.await(lapsed), end);
          // The approval is gone. One that only expired would still say so here.
          assert.equal((yield* deliver(id).pipe(Effect.flip)).reason, "ref_unavailable");
          assert.deepEqual(state.delivered, []);
        }),
      { browserUse, typedValue: "synthetic-browser-password" },
    ),
);

it.effect.each([
  { name: "a vault reference", options: {} },
  {
    name: "a typed browser value",
    options: { browserUse, typedValue: "synthetic-browser-password" },
  },
])("only the agent that asked can use $name", ({ options }) =>
  withBroker(
    ({ service, approve, deliver, state }) =>
      Effect.gen(function* () {
        const approvalId = yield* approve;
        for (const other of [
          // Another thread's agent, then other sessions that claim this thread.
          { ...caller, threadId: ThreadId.make("other-thread"), providerSessionId: "other-agent" },
          { ...caller, threadId: ThreadId.make("other-thread") },
          { ...caller, providerSessionId: "other-agent" },
          { ...caller, providerSessionId },
        ]) {
          const denied = yield* service
            .deliver(
              {
                approvalId,
                ref,
                projectId,
                delivery: "secretRef",
                caller: other,
                destination:
                  options.browserUse === undefined
                    ? destination
                    : { kind: "browser-field", binding: options.browserUse },
              },
              () => Effect.die("Another agent received the value"),
            )
            .pipe(Effect.flip);
          assert.equal(denied.reason, "ref_unavailable");
        }
        assert.equal(state.reads, 0);
        assert.equal(yield* deliver(approvalId), "delivered");
      }),
    options,
  ),
);

it.effect("a delivery whose approval no longer exists reports that it ended", () =>
  withBroker(({ service }) =>
    Effect.gen(function* () {
      const ends: Array<string> = [];
      const refused = yield* service
        .deliver(
          {
            approvalId: "granted-before-a-restart",
            ref,
            projectId,
            delivery: "secretRef",
            caller,
            destination,
            onEnd: (end) => Effect.sync(() => void ends.push(end)),
          },
          () => Effect.die("An approval that does not exist reached the sink"),
        )
        .pipe(Effect.flip);
      assert.equal(refused.reason, "ref_unavailable");
      assert.deepEqual(ends, ["revoked"]);
    }),
  ),
);

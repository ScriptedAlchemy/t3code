import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type RunId,
  type ThreadPolicyWorkTarget,
} from "@t3tools/contracts";
import type {
  FeatureDomainImplementation,
  FeatureDomainPlan,
  FeatureHostIntent,
} from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type {
  FeatureThreadKindDeclaration,
  FeatureThreadKindImplementation,
  FeatureThreadRoutingInput,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainRegistry from "../plugins/DomainRegistry.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import * as ThreadPolicyContinuation from "../plugins/ThreadPolicyContinuation.ts";
import * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "../plugins/ThreadPolicyRouting.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const environmentId = EnvironmentId.make("child-work-environment");
const projectId = ProjectId.make("child-work-project");
const providerInstanceId = ProviderInstanceId.make("child-work-provider");
const modelSelection = { instanceId: providerInstanceId, model: "child-work-model" };
const State = Schema.Struct({ count: Schema.Int });
const decodeState = Schema.decodeUnknownSync(State);
const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "plugin", localId: "augment", contractVersion: "1", domainId: "review" },
  continuation: {
    type: "plugin",
    localId: "settled",
    contractVersion: "1",
    domainId: "review",
    maxContinuations: 2,
  },
};
const domain: FeatureDomainImplementation = {
  declaration: {
    localId: "review",
    stateVersion: 1,
    commands: [],
    events: [{ localId: "decided", version: 1 }],
    tasks: [],
  },
  state: State,
  initialState: { count: 0 },
  commands: [],
  events: [{ localId: "decided", version: 1, payload: State }],
  tasks: [],
};
const release: FeaturePluginRelease = {
  format: 10,
  pluginId: "example/thread-child-work",
  releaseId: "child-work-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  domains: [domain.declaration],
  threadKinds: [declaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
};
const selection = {
  kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: {},
};
const providerLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
  Effect.map(ProviderAdapter.ProviderAdapterV2, (adapter) => [adapter]),
).pipe(
  Layer.provide(
    Layer.mock(ProviderAdapter.ProviderAdapterV2)({
      instanceId: providerInstanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    }),
  ),
);

function layerRuntime(
  name: string,
  afterDecision?: () => Effect.Effect<void>,
  adapters: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2> = providerLayer,
) {
  const database = SqlitePersistence.layerMemory;
  const environment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const stores = Layer.mergeAll(
    DomainStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
  ).pipe(Layer.provide(Layer.merge(database, NodeCrypto.layer)));
  const features = Layer.merge(DomainRegistry.layer, ThreadPolicyRegistry.layer);
  const continuationStore = ThreadPolicyContinuationStore.layer.pipe(
    Layer.provide(Layer.mergeAll(stores, environment, database, NodeCrypto.layer)),
  );
  const continuation = ThreadPolicyContinuation.layer.pipe(
    Layer.provide(Layer.mergeAll(features, stores, environment)),
  );
  const baseRouting = ThreadPolicyRouting.layer.pipe(
    Layer.provide(Layer.mergeAll(features, stores, environment)),
  );
  const routing =
    afterDecision === undefined
      ? baseRouting
      : Layer.effect(
          ThreadPolicyRouting.ThreadPolicyRouting,
          Effect.gen(function* () {
            const compiler = yield* ThreadPolicyRouting.ThreadPolicyRouting;
            return {
              ...compiler,
              prepare: (input: Parameters<typeof compiler.prepare>[0]) =>
                compiler.prepare(input).pipe(Effect.tap(afterDecision)),
            };
          }),
        ).pipe(Layer.provide(baseRouting));
  return ProviderReplayHarness.layerWithRegistry({ name }, adapters, {
    databaseLayer: database,
    runEffectWorker: false,
    runContinuationWorker: false,
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        features,
        stores,
        routing,
        continuation,
        continuationStore,
        environment,
        database,
      ),
    ),
  );
}

const plan = (count: number, intents: ReadonlyArray<FeatureHostIntent>): FeatureDomainPlan => ({
  state: { count },
  events: [{ localId: "decided", version: 1, payload: { count } }],
  intents,
  jobs: [],
  result: null,
});

const route = (
  input: FeatureThreadRoutingInput,
  retainedTarget?: ThreadPolicyWorkTarget,
  initialExecutionKey?: string,
): ReturnType<NonNullable<FeatureThreadKindImplementation["routing"]>> => {
  const work = input.relatedWork?.find((entry) => entry.target.key === "review");
  const target = retainedTarget ?? work?.target;
  const key = input.command.text === "interrupt-initial" ? "initial" : "follow-up";
  const execution = work?.executions.find((entry) => entry.key === key);
  let intents: FeatureHostIntent[];
  if (input.command.text === "create") {
    intents = [
      {
        type: "related-work.create",
        key: "review",
        task: "Review the change",
        ...(initialExecutionKey === undefined ? {} : { initialExecutionKey }),
      },
    ];
  } else if (
    (input.command.text === "enqueue" || input.command.text === "enqueue-initial") &&
    target !== undefined
  ) {
    intents = [
      {
        type: "related-work.enqueue",
        target,
        key: input.command.text === "enqueue-initial" ? "initial" : "follow-up",
        text: "Review the follow-up",
      },
    ];
  } else if (input.command.text === "cancel" && target !== undefined && execution !== undefined) {
    intents = [{ type: "related-work.cancel", target, key: execution.key, runId: execution.runId }];
  } else if (
    (input.command.text === "interrupt" || input.command.text === "interrupt-initial") &&
    target !== undefined &&
    execution?.active !== undefined
  ) {
    intents = [
      {
        type: "related-work.interrupt",
        target,
        key: execution.key,
        runId: execution.runId,
        ...execution.active,
      },
    ];
  } else {
    return { type: "refused", reason: "invalid-request" };
  }
  return { type: "augment", plan: plan(decodeState(input.snapshot.state).count + 1, intents) };
};

const routeInitial = (input: FeatureThreadRoutingInput) => route(input, undefined, "initial");

const activate = Effect.fn("ThreadPolicyChildWork.integration.activate")(function* (
  routing: NonNullable<FeatureThreadKindImplementation["routing"]> = route,
  continuation: NonNullable<FeatureThreadKindImplementation["continuation"]> = () => ({
    type: "refused",
    reason: "unsupported",
  }),
  format: 10 | 11 | 12 = 10,
) {
  const activeRelease = { ...release, format } satisfies FeaturePluginRelease;
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  const domains = yield* DomainRegistry.DomainRegistry;
  const continuations = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry.configure({ format: 1, plugins: [{ enabled: true, release: activeRelease }] });
  yield* domains
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      domain,
      isAdmitted: () => true,
    })
    .pipe(Scope.provide(scope));
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: { declaration, config: Schema.Struct({}), routing, continuation },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  yield* continuations.install(activeRelease, () => true);
  yield* registry.finish;
  return scope;
});

const createProject = Effect.fn("ThreadPolicyChildWork.integration.createProject")(function* (
  workspaceRoot = "/fixture",
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make("child-work:project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("child-work:project"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(now),
      type: "project.created",
      payload: {
        projectId,
        title: "Child work",
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

const create = (id: string): Extract<OrchestrationV2Command, { type: "thread.create" }> => ({
  type: "thread.create",
  commandId: CommandId.make(`${id}:create`),
  threadId: ThreadId.make(id),
  projectId,
  createdBy: "user",
  creationSource: "web",
  title: "Owned child integration",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  policySelection: selection,
  initialMessage: { messageId: MessageId.make(`${id}:message`), text: "create", attachments: [] },
});

const send = (
  threadId: ThreadId,
  id: string,
  text: string,
): Extract<OrchestrationV2Command, { type: "message.dispatch" }> => ({
  type: "message.dispatch",
  commandId: CommandId.make(id),
  threadId,
  messageId: MessageId.make(`${id}:message`),
  text,
  attachments: [],
  createdBy: "user",
  creationSource: "web",
  dispatchMode: { type: "queue_after_active" },
});

const steer = (
  threadId: ThreadId,
  id: string,
  text: string,
  targetRunId: RunId,
): Extract<OrchestrationV2Command, { type: "message.dispatch" }> => ({
  ...send(threadId, id, text),
  dispatchMode: { type: "steer_active", targetRunId },
});

const identity = (threadId: ThreadId) => ({
  pluginId: release.pluginId,
  domainId: domain.declaration.localId,
  scope: { environmentId, projectId, threadId },
});

const seed = Effect.fn("ThreadPolicyChildWork.integration.seed")(function* (
  id: string,
  workspaceRoot?: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* createProject(workspaceRoot);
  const command = create(id);
  yield* orchestrator.dispatch(command);
  const parent = yield* orchestrator.getThreadProjection(command.threadId);
  const task = parent.subagents[0]!;
  const parentRunId = task.runId;
  const policyOwnership = task.policyOwnership;
  if (parentRunId === null) return yield* Effect.die("The fixture requires a parent run.");
  if (policyOwnership === undefined)
    return yield* Effect.die("The fixture requires a policy-owned child.");
  assert.isNotNull(task.childThreadId);
  return {
    parentId: command.threadId,
    parentRunId,
    task: { ...task, runId: parentRunId, policyOwnership },
    childId: task.childThreadId!,
  };
});

const awaitRunStatus = Effect.fn("ThreadPolicyChildWork.integration.awaitRunStatus")(function* (
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
  afterSequence: number,
) {
  const sink = yield* EventSink.EventSinkV2;
  const event = yield* sink.stream({ threadId, afterSequence, eventType: "run.updated" }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "run.updated" &&
        event.payload.id === runId &&
        event.payload.status === status,
    ),
    Stream.runHead,
  );
  assert.isTrue(Option.isSome(event));
});

const makeControlledProvider = Effect.fn("ThreadPolicyChildWork.integration.makeProvider")(
  function* (
    options: {
      readonly beforeExact?: Effect.Effect<void>;
      readonly failExact?: boolean;
      readonly failExactFor?: number;
      readonly supportsExact?: boolean;
      readonly steers?: boolean;
    } = {},
  ) {
    const driver = ProviderDriverKind.make("codex");
    const exactFailuresLeft = yield* Ref.make(options.failExactFor ?? 0);
    const exactCalls = yield* Ref.make<
      ReadonlyArray<ProviderAdapter.ProviderAdapterV2ExactInterruptInput>
    >([]);
    const genericCalls = yield* Ref.make<
      ReadonlyArray<ProviderAdapter.ProviderAdapterV2InterruptInput>
    >([]);
    const steerCalls = yield* Ref.make<ReadonlyArray<ProviderAdapter.ProviderAdapterV2SteerInput>>(
      [],
    );
    const executions = new Map<
      RunId,
      {
        readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
        readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
        turn: OrchestrationV2ProviderTurn;
      }
    >();
    const matchesExecution = (
      input: Omit<ProviderAdapter.ProviderAdapterV2ExactInterruptInput, "isCurrent">,
    ) => {
      const execution = executions.get(input.runId);
      return (
        execution?.turn.status === "running" &&
        execution.input.threadId === input.threadId &&
        execution.input.attemptId === input.attemptId &&
        execution.turn.id === input.providerTurnId &&
        execution.turn.providerThreadId === input.providerThread.id &&
        execution.turn.nativeTurnRef?.nativeId === input.nativeTurnId &&
        execution.input.providerThread.nativeThreadRef?.nativeId === input.nativeThreadId
      );
    };
    const finish = Effect.fn("ThreadPolicyChildWork.integration.finishProviderTurn")(function* (
      runId: RunId,
      status: "completed" | "interrupted" | "failed",
    ) {
      const execution = executions.get(runId);
      if (execution === undefined)
        return yield* Effect.die(`Missing fixture provider run ${runId}.`);
      const now = yield* DateTime.now;
      execution.turn = { ...execution.turn, status, completedAt: now };
      yield* Queue.offer(execution.events, {
        type: "provider_turn.updated",
        driver,
        threadId: execution.input.threadId,
        providerTurn: execution.turn,
      });
      yield* Queue.offer(execution.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: execution.turn.providerThreadId,
        providerTurnId: execution.turn.id,
        runOrdinal: execution.input.runOrdinal,
        ...(status === "failed"
          ? {
              status,
              failureItemOrdinal: 1,
              failure: {
                class: "validation_error",
                message: "The provider rejected the original prompt.",
                code: null,
                retryable: false,
              },
            }
          : { status, failure: null }),
        threadDisposition: "reusable",
      });
    });
    const adapter = ProviderAdapter.ProviderAdapterV2.of({
      instanceId: providerInstanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (opened) =>
        Effect.gen(function* () {
          const cwd = opened.runtimePolicy.cwd;
          if (cwd === null) return yield* Effect.die("The fixture requires a workspace.");
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* Effect.addFinalizer(() => Queue.shutdown(events));
          return {
            instanceId: providerInstanceId,
            driver,
            providerSessionId: opened.providerSessionId,
            providerSession: {
              id: opened.providerSessionId,
              providerInstanceId,
              driver,
              status: "ready",
              cwd,
              model: opened.modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            hasPendingBackgroundWork: Effect.succeed(false),
            hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
            ensureThread: (input) =>
              input.existingProviderThread === undefined
                ? Effect.die("The fixture requires the host's persisted provider thread.")
                : Effect.succeed({
                    ...input.existingProviderThread,
                    providerSessionId: opened.providerSessionId,
                    nativeThreadRef: {
                      driver,
                      nativeId: `native:${input.existingProviderThread.id}`,
                      strength: "strong",
                    },
                    status: "idle",
                  }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (input) =>
              Effect.gen(function* () {
                const startedAt = yield* DateTime.now;
                const turn: OrchestrationV2ProviderTurn = {
                  id: ProviderTurnId.make(`child-work:turn:${input.attemptId}`),
                  providerThreadId: input.providerThread.id,
                  nodeId: input.rootNodeId,
                  runAttemptId: input.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${input.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: input.providerTurnOrdinal,
                  status: "running",
                  startedAt,
                  completedAt: null,
                };
                executions.set(input.runId, { input, turn, events });
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  threadId: input.threadId,
                  providerTurn: turn,
                });
              }),
            steerTurn: (input) =>
              options.steers === true
                ? Ref.update(steerCalls, (calls) => [...calls, input])
                : Effect.die("The fixture must not steer another execution."),
            interruptTurn: (input) =>
              Ref.update(genericCalls, (calls) => [...calls, input]).pipe(
                Effect.andThen(Effect.die("Policy interruption must not use generic Stop.")),
              ),
            ...(options.supportsExact === false
              ? {}
              : {
                  exactInterrupt: {
                    canInterrupt: (
                      input: Omit<
                        ProviderAdapter.ProviderAdapterV2ExactInterruptInput,
                        "isCurrent"
                      >,
                    ) => Effect.sync(() => matchesExecution(input)),
                    interrupt: (input: ProviderAdapter.ProviderAdapterV2ExactInterruptInput) =>
                      Effect.gen(function* () {
                        yield* options.beforeExact ?? Effect.void;
                        if (!(yield* input.isCurrent)) return "stale" as const;
                        if (!matchesExecution(input)) return "stale" as const;
                        yield* Ref.update(exactCalls, (calls) => [...calls, input]);
                        const failThis =
                          options.failExact === true || (yield* Ref.get(exactFailuresLeft)) > 0;
                        if (failThis)
                          yield* Ref.update(exactFailuresLeft, (left) => Math.max(0, left - 1));
                        if (failThis) {
                          return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                            driver,
                            providerThreadId: input.providerThread.id,
                            providerTurnId: input.providerTurnId,
                            timeoutMs: 1,
                          });
                        }
                        yield* finish(input.runId, "interrupted");
                        return "interrupted" as const;
                      }),
                  },
                }),
            unloadThread: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("No approval is pending in this fixture."),
            readThreadSnapshot: ({ providerThread }) =>
              Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
            rollbackThread: () => Effect.die("The interruption must not roll back a thread."),
            forkThread: () =>
              Effect.die("The active source uses portable context in this fixture."),
          } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
        }),
    });
    return {
      layer: ProviderAdapterRegistry.layerSingle(adapter),
      finish,
      exactCalls,
      genericCalls,
      steerCalls,
    };
  },
);

const seedActivePolicyExecution = Effect.fn("ThreadPolicyChildWork.integration.seedActive")(
  function* (
    id: string,
    provider: Effect.Success<ReturnType<typeof makeControlledProvider>>,
    continuation?: NonNullable<FeatureThreadKindImplementation["continuation"]>,
    executionKey: "follow-up" | "initial" = "follow-up",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-child-policy-interrupt-",
    });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sink = yield* EventSink.EventSinkV2;
    const scope = yield* activate(
      executionKey === "initial" ? routeInitial : route,
      continuation,
      executionKey === "initial" ? 12 : 11,
    );
    const seeded = yield* seed(id, workspaceRoot);
    const child = yield* orchestrator.getThreadProjection(seeded.childId);
    const original = child.runs[0]!;
    yield* worker.drain();
    let execution = original;
    let afterSequence = 0;
    if (executionKey === "follow-up") {
      yield* awaitProviderTurn(seeded.childId, original.id);
      yield* orchestrator.dispatch(send(seeded.parentId, `${id}:enqueue`, "enqueue"));
      const queued = yield* orchestrator.getThreadProjection(seeded.childId);
      execution = queued.runs.find((run) => run.policyWork?.key === "follow-up")!;
      afterSequence = yield* sink.latestSequence({ threadId: seeded.childId });
      yield* provider.finish(original.id, "completed");
      yield* awaitRunStatus(seeded.childId, original.id, "completed", afterSequence);
      yield* worker.drain();
      yield* awaitRunStatus(seeded.childId, execution.id, "starting", afterSequence);
      yield* worker.drain();
    }
    yield* awaitRunStatus(seeded.childId, execution.id, "running", afterSequence);
    const started = yield* orchestrator.getThreadProjection(seeded.childId);
    const startedRun = started.runs.find((run) => run.id === execution.id)!;
    const turnStarted = yield* sink
      .stream({
        threadId: seeded.childId,
        afterSequence,
        eventType: "provider-turn.updated",
      })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "provider-turn.updated" &&
            event.payload.runAttemptId === startedRun.activeAttemptId &&
            event.payload.providerThreadId === startedRun.providerThreadId &&
            event.payload.nodeId === startedRun.rootNodeId &&
            event.payload.status === "running",
        ),
        Stream.runHead,
      );
    assert.isTrue(Option.isSome(turnStarted));
    const active = yield* orchestrator.getThreadProjection(seeded.childId);
    const run = active.runs.find((run) => run.id === execution.id)!;
    const attempt = active.attempts.find((attempt) => attempt.id === run.activeAttemptId)!;
    const providerTurns = active.providerTurns.filter(
      (turn) =>
        turn.runAttemptId === attempt.id &&
        turn.providerThreadId === run.providerThreadId &&
        turn.nodeId === run.rootNodeId &&
        turn.status === "running",
    );
    assert.strictEqual(providerTurns.length, 1);
    const providerTurn = providerTurns[0]!;
    assert.strictEqual(providerTurn.status, "running");
    return { ...seeded, scope, run, attempt, providerTurn };
  },
);

const awaitProviderTurn = Effect.fn("ThreadPolicyChildWork.integration.awaitProviderTurn")(
  function* (threadId: ThreadId, runId: RunId) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* awaitRunStatus(threadId, runId, "running", 0);
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((entry) => entry.id === runId)!;
    const sink = yield* EventSink.EventSinkV2;
    const started = yield* sink
      .stream({ threadId, afterSequence: 0, eventType: "provider-turn.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "provider-turn.updated" &&
            event.payload.runAttemptId === run.activeAttemptId &&
            event.payload.status === "running",
        ),
        Stream.runHead,
      );
    assert.isTrue(Option.isSome(started));
  },
);

const withControlledProvider = <E>(
  name: string,
  test: (
    provider: Effect.Success<ReturnType<typeof makeControlledProvider>>,
    workspaceRoot: string,
  ) => Effect.Effect<void, E, Layer.Success<ReturnType<typeof layerRuntime>> | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-policy-" });
    const provider = yield* makeControlledProvider();
    yield* test(provider, workspaceRoot).pipe(
      Effect.provide(layerRuntime(name, undefined, provider.layer)),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const awaitTaskCompletion = Effect.fn("ThreadPolicyChildWork.integration.awaitTaskCompletion")(
  function* (parentId: ThreadId, taskId: NodeId) {
    const sink = yield* EventSink.EventSinkV2;
    const completion = yield* sink
      .stream({ threadId: parentId, afterSequence: 0, eventType: "subagent.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.id === taskId &&
            event.payload.status === "completed",
        ),
        Stream.runHead,
      );
    assert.isTrue(Option.isSome(completion));
  },
);

it.effect(
  "commits original execution ownership atomically and keeps its key reserved after downgrade",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      let decisions = 0;
      const scope = yield* activate(
        (input) => {
          decisions++;
          return routeInitial(input);
        },
        undefined,
        12,
      );
      yield* createProject();
      const command = create("child-work-initial");
      yield* sql`CREATE TRIGGER refuse_initial_work_receipt BEFORE INSERT
        ON orchestration_command_receipts WHEN NEW.command_id = 'child-work-initial:create'
        BEGIN SELECT RAISE(ABORT, 'fixture initial receipt failure'); END`;
      assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(command).pipe(Effect.result)));
      assert.isNull(yield* projections.findThread(command.threadId));
      assert.isEmpty(yield* projections.listActiveShellIndex());
      assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
      assert.isNull(yield* domains.inspect(identity(command.threadId)));
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      yield* sql`DROP TRIGGER refuse_initial_work_receipt`;

      const accepted = yield* orchestrator.dispatch(command);
      const parent = yield* orchestrator.getThreadProjection(command.threadId);
      assert.strictEqual(parent.subagents.length, 1);
      const task = parent.subagents[0]!;
      if (task.childThreadId === null) return yield* Effect.die("The owned child is missing.");
      if (task.runId === null) return yield* Effect.die("The owned child requires a parent run.");
      if (task.policyOwnership === undefined)
        return yield* Effect.die("The child requires persisted policy ownership.");
      const childId = task.childThreadId;
      const child = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(child.runs.length, 1);
      const original = child.runs[0]!;
      assert.strictEqual(original.status, "starting");
      assert.strictEqual(original.delegatedTaskId, task.id);
      assert.deepEqual(original.policyWork, {
        parentThreadId: command.threadId,
        parentRunId: task.runId,
        taskId: task.id,
        owner: task.policyOwnership,
        key: "initial",
        commandId: command.commandId,
        queuedOrdinal: 1,
        origin: "create",
      });
      const state = yield* domains.inspect(identity(command.threadId));
      assert.deepEqual(state?.state, { count: 1 });
      const observations = yield* domains.readCommitted(identity(command.threadId));
      assert.strictEqual(observations.length, 1);
      assert.strictEqual(observations[0]?.commandId, command.commandId);
      assert.strictEqual(observations[0]?.coreSequence, accepted.sequence);
      const effects = yield* outbox.listByCommandId(command.commandId);
      const replay = yield* orchestrator.dispatch(command);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, accepted.sequence);
      assert.strictEqual(decisions, 2);
      assert.deepEqual(yield* orchestrator.getThreadProjection(command.threadId), parent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
      assert.deepEqual(yield* domains.inspect(identity(command.threadId)), state);
      assert.deepEqual(yield* outbox.listByCommandId(command.commandId), effects);

      for (const format of [12, 11] as const) {
        if (format === 11) {
          yield* Scope.close(scope, Exit.void);
          yield* activate(
            (input) => {
              assert.isFalse(
                input.relatedWork?.some((work) =>
                  work.executions.some((execution) => execution.key === "initial"),
                ) ?? false,
              );
              return route(input);
            },
            undefined,
            11,
          );
        }
        const collision = send(
          command.threadId,
          `child-work:initial-collision:${format}`,
          "enqueue-initial",
        );
        const refusal = yield* orchestrator.dispatch(collision).pipe(Effect.flip);
        assert.strictEqual(refusal._tag, "ThreadPolicyRefusal");
        if (refusal._tag === "ThreadPolicyRefusal")
          assert.strictEqual(refusal.reason, "invalid-decision");
        assert.deepEqual(yield* orchestrator.getThreadProjection(command.threadId), parent);
        assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
        assert.deepEqual(yield* domains.inspect(identity(command.threadId)), state);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(collision.commandId)));
        assert.isEmpty(yield* outbox.listByCommandId(collision.commandId));
      }
      yield* orchestrator.dispatch(send(command.threadId, "child-work:fresh-key", "enqueue"));
      const afterDowngrade = yield* orchestrator.getThreadProjection(childId);
      assert.deepEqual(
        afterDowngrade.runs.map((run) => run.policyWork?.key),
        ["initial", "follow-up"],
      );
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 2 });
    }).pipe(Effect.provide(layerRuntime("child-work-initial")), Effect.scoped),
);

it.effect(
  "atomically enqueues exact owned work and cancels only that queued execution on replay",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      let decisions = 0;
      yield* activate((input) => {
        decisions++;
        return route(input);
      });
      const { parentId, childId, task } = yield* seed("child-work-exact");
      const user = send(childId, "child-work:user", "Keep the user's queued request");
      yield* orchestrator.dispatch(user);
      const enqueue = send(parentId, "child-work:enqueue", "enqueue");
      const committed = yield* orchestrator.dispatch(enqueue);
      const child = yield* orchestrator.getThreadProjection(childId);
      const policyRun = child.runs.find((run) => run.policyWork?.key === "follow-up")!;
      const userRun = child.runs.find((run) => run.userMessageId === user.messageId)!;
      assert.strictEqual(child.runs.length, 3);
      assert.strictEqual(policyRun.status, "queued");
      assert.strictEqual(policyRun.delegatedTaskId, task.id);
      assert.deepEqual(policyRun.policyWork, {
        parentThreadId: parentId,
        parentRunId: task.runId,
        taskId: task.id,
        owner: task.policyOwnership,
        key: "follow-up",
        commandId: enqueue.commandId,
        queuedOrdinal: policyRun.ordinal,
      });
      assert.strictEqual(userRun.policyWork, undefined);
      const observations = yield* domains.readCommitted(identity(parentId));
      assert.strictEqual(observations.at(-1)?.coreSequence, committed.sequence);
      assert.strictEqual(observations.at(-1)?.commandId, enqueue.commandId);
      const replay = yield* orchestrator.dispatch(enqueue);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, committed.sequence);
      assert.strictEqual(decisions, 2);
      const cancel = send(parentId, "child-work:cancel", "cancel");
      const cancelled = yield* orchestrator.dispatch(cancel);
      const afterCancel = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(
        afterCancel.runs.find((run) => run.id === policyRun.id)?.status,
        "cancelled",
      );
      assert.deepEqual(
        afterCancel.runs.find((run) => run.id === userRun.id),
        userRun,
      );
      assert.deepEqual(afterCancel.runs[0], child.runs[0]);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 3 });
      assert.strictEqual((yield* orchestrator.dispatch(cancel)).sequence, cancelled.sequence);
      yield* orchestrator.dispatch(enqueue);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), afterCancel);
      assert.strictEqual(decisions, 3);
    }).pipe(Effect.provide(layerRuntime("child-work-exact")), Effect.scoped),
);

it.effect("a user edit releases a queued policy prompt so a later policy cancel is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const seen: Array<number> = [];
    yield* activate((input) => {
      const work = input.relatedWork?.find((entry) => entry.target.key === "review");
      seen.push(work?.executions.length ?? 0);
      return route(input);
    });
    const { parentId, childId } = yield* seed("child-work-edited");
    yield* orchestrator.dispatch(send(parentId, "child-work:edited-enqueue", "enqueue"));
    const before = yield* orchestrator.getThreadProjection(childId);
    const policyRun = before.runs.find((run) => run.policyWork?.key === "follow-up")!;
    assert.strictEqual(policyRun.status, "queued");
    const editedText = "The user replaced the policy's prompt";
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("child-work:edit"),
      threadId: childId,
      runId: policyRun.id,
      text: editedText,
    });
    const edited = yield* orchestrator.getThreadProjection(childId);
    const editedRun = edited.runs.find((run) => run.id === policyRun.id)!;
    assert.strictEqual(editedRun.userMessageId, policyRun.userMessageId);
    assert.strictEqual(editedRun.status, "queued");
    assert.strictEqual(editedRun.policyWork, undefined);
    assert.strictEqual(
      edited.messages.find((message) => message.id === policyRun.userMessageId)?.text,
      editedText,
    );
    const cancel = send(parentId, "child-work:edited-cancel", "cancel");
    const error = yield* orchestrator.dispatch(cancel).pipe(Effect.flip);
    assert.deepEqual(seen, [0, 0, 0]);
    assert.strictEqual(error._tag, "ThreadPolicyRefusal");
    if (error._tag === "ThreadPolicyRefusal") assert.strictEqual(error.reason, "refused");
    assert.deepEqual(yield* orchestrator.getThreadProjection(childId), edited);
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(cancel.commandId)));
    assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
  }).pipe(Effect.provide(layerRuntime("child-work-edited")), Effect.scoped),
);

it.effect(
  "rolls child, parent, and domain changes back when the source receipt cannot commit",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      yield* activate();
      const { parentId, childId } = yield* seed("child-work-rollback");
      const beforeParent = yield* orchestrator.getThreadProjection(parentId);
      const beforeChild = yield* orchestrator.getThreadProjection(childId);
      const beforeDomain = yield* domains.inspect(identity(parentId));
      const enqueue = send(parentId, "child-work:receipt-fails", "enqueue");
      yield* sql`CREATE TRIGGER refuse_child_work_receipt BEFORE INSERT
      ON orchestration_command_receipts WHEN NEW.command_id = 'child-work:receipt-fails'
      BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`;
      assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(enqueue).pipe(Effect.result)));
      assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), beforeParent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), beforeChild);
      assert.deepEqual(yield* domains.inspect(identity(parentId)), beforeDomain);
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(enqueue.commandId)));
      assert.isEmpty(yield* outbox.listByCommandId(enqueue.commandId));
      yield* sql`DROP TRIGGER refuse_child_work_receipt`;
      yield* orchestrator.dispatch(enqueue);
      const after = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(after.runs.filter((run) => run.policyWork !== undefined).length, 1);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
    }).pipe(Effect.provide(layerRuntime("child-work-rollback")), Effect.scoped),
);

it.effect("refuses cancellation after the exact policy execution has started or settled", () =>
  withControlledProvider("child-work-started", (provider, workspaceRoot) =>
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const sink = yield* EventSink.EventSinkV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      let cancellation: Extract<FeatureHostIntent, { type: "related-work.cancel" }> | undefined;
      yield* activate((input) => {
        if (input.command.text === "cancel") {
          const work = input.relatedWork?.find((entry) => entry.target.key === "review");
          const execution = work?.executions.find((entry) => entry.key === "follow-up");
          if (work !== undefined && execution !== undefined)
            cancellation = {
              type: "related-work.cancel",
              target: work.target,
              key: execution.key,
              runId: execution.runId,
            };
          if (cancellation !== undefined)
            return {
              type: "augment",
              plan: plan(decodeState(input.snapshot.state).count + 1, [cancellation]),
            };
        }
        return route(input);
      });
      const { parentId, childId, task } = yield* seed("child-work-started", workspaceRoot);
      yield* orchestrator.dispatch(send(parentId, "child-work:started-enqueue", "enqueue"));
      const original = yield* orchestrator.getThreadProjection(childId);
      const policyRun = original.runs.find((run) => run.policyWork !== undefined)!;
      const afterSequence = yield* sink.latestSequence({ threadId: childId });
      const initial = original.runs[0]!;
      yield* worker.drain();
      yield* awaitProviderTurn(childId, initial.id);
      yield* provider.finish(initial.id, "completed");
      yield* awaitRunStatus(childId, initial.id, "completed", afterSequence);
      yield* worker.drain();
      yield* awaitRunStatus(childId, policyRun.id, "starting", afterSequence);
      yield* worker.drain();
      yield* awaitProviderTurn(childId, policyRun.id);
      for (const status of ["running", "completed"] as const) {
        if (status === "completed") {
          yield* provider.finish(policyRun.id, "completed");
          yield* awaitRunStatus(childId, policyRun.id, "completed", afterSequence);
          yield* worker.drain();
          yield* awaitTaskCompletion(parentId, task.id);
        }
        const before = yield* orchestrator.getThreadProjection(childId);
        const command = send(parentId, `child-work:cancel-${status}`, "cancel");
        const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ThreadPolicyRefusal");
        if (error._tag === "ThreadPolicyRefusal")
          assert.strictEqual(error.reason, status === "running" ? "busy" : "invalid-decision");
        assert.deepEqual(yield* orchestrator.getThreadProjection(childId), before);
        assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      }
    }),
  ),
);

it.effect("ordinary child follow-ups do not inherit ownership or revive an old task handle", () =>
  withControlledProvider("child-work-user-episode", (provider, workspaceRoot) =>
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      let retained: ThreadPolicyWorkTarget | undefined;
      yield* activate((input) => route(input, retained));
      const { parentId, childId, task } = yield* seed("child-work-user-episode", workspaceRoot);
      retained = {
        parentRunId: task.runId,
        taskId: task.id,
        childThreadId: childId,
        key: "review",
      };
      const child = yield* orchestrator.getThreadProjection(childId);
      const initial = child.runs[0]!;
      yield* worker.drain();
      yield* awaitProviderTurn(childId, initial.id);
      yield* provider.finish(initial.id, "completed");
      yield* awaitRunStatus(childId, initial.id, "completed", 0);
      yield* worker.drain();
      yield* awaitTaskCompletion(parentId, task.id);
      const user = send(childId, "child-work:new-user-episode", "A separate user request");
      yield* orchestrator.dispatch(user);
      const afterUser = yield* orchestrator.getThreadProjection(childId);
      const userRun = afterUser.runs.find((run) => run.userMessageId === user.messageId)!;
      const parent = yield* orchestrator.getThreadProjection(parentId);
      const followup = parent.subagents.find((row) => row.id === userRun.delegatedTaskId)!;
      assert.notStrictEqual(followup.id, task.id);
      assert.strictEqual(followup.policyOwnership, undefined);
      assert.strictEqual(userRun.policyWork, undefined);
      const command = send(parentId, "child-work:stale-target", "enqueue");
      const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadPolicyRefusal");
      if (error._tag === "ThreadPolicyRefusal")
        assert.strictEqual(error.reason, "invalid-decision");
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), afterUser);
      assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), parent);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 1 });
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
    }),
  ),
);

it.effect("a child revision change after preparation rolls the entire stale decision back", () =>
  Effect.gen(function* () {
    const prepared = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let pause = false;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* activate();
      const { parentId, childId } = yield* seed("child-work-race");
      const beforeParent = yield* orchestrator.getThreadProjection(parentId);
      const command = send(parentId, "child-work:racing-enqueue", "enqueue");
      pause = true;
      const deciding = yield* orchestrator.dispatch(command).pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(prepared);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("child-work:concurrent-child-change"),
        threadId: childId,
        title: "Changed during the policy decision",
      });
      const changed = yield* orchestrator.getThreadProjection(childId);
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(deciding);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
        if (result.failure._tag === "ThreadPolicyRefusal")
          assert.strictEqual(result.failure.reason, "stale-decision");
      }
      assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), beforeParent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), changed);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 1 });
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
    }).pipe(
      Effect.provide(
        layerRuntime("child-work-race", () =>
          pause
            ? Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void,
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "a committed parent Stop blocks queued policy work before its child stop effect drains",
  () =>
    withControlledProvider("child-work-stop", (provider, workspaceRoot) =>
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* activate();
        const { parentId, childId } = yield* seed("child-work-stop", workspaceRoot);
        yield* orchestrator.dispatch(send(parentId, "child-work:stop-enqueue", "enqueue"));
        const user = send(childId, "child-work:stop-user", "Keep this queued user message");
        yield* orchestrator.dispatch(user);
        const child = yield* orchestrator.getThreadProjection(childId);
        const policyRun = child.runs.find((run) => run.policyWork !== undefined)!;
        const userRun = child.runs.find((run) => run.userMessageId === user.messageId)!;
        const initial = child.runs[0]!;
        yield* worker.drain();
        yield* awaitProviderTurn(childId, initial.id);
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("child-work:parent-stop"),
          threadId: parentId,
        });
        yield* provider.finish(initial.id, "failed");
        yield* awaitRunStatus(childId, initial.id, "failed", 0);
        yield* awaitRunStatus(childId, policyRun.id, "cancelled", 0);
        yield* awaitRunStatus(childId, userRun.id, "starting", 0);
        const after = yield* orchestrator.getThreadProjection(childId);
        assert.deepEqual(
          after.runs.map(({ id, status }) => ({ id, status })),
          [
            { id: initial.id, status: "failed" },
            { id: policyRun.id, status: "cancelled" },
            { id: userRun.id, status: "starting" },
          ],
        );
        const retainedUserRun = after.runs.find((run) => run.id === userRun.id);
        assert.strictEqual(retainedUserRun?.userMessageId, user.messageId);
        assert.strictEqual(retainedUserRun?.status, "starting");
        assert.notStrictEqual(retainedUserRun?.queueHeld, true);
        assert.strictEqual(
          after.messages.find((message) => message.id === user.messageId)?.text,
          user.text,
        );
      }),
    ),
);

it.effect(
  "a terminal parent can atomically enqueue its still-open child from a complete continuation",
  () =>
    withControlledProvider("child-work-continuation", (provider, workspaceRoot) =>
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const domains = yield* DomainStore.DomainStore;
        const continuations = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
        let decisions = 0;
        yield* activate(route, (input) => {
          decisions++;
          const work = input.relatedWork?.[0];
          if (work === undefined) return { type: "refused", reason: "invalid-request" };
          return {
            type: "complete",
            plan: plan(decodeState(input.snapshot.state).count + 1, [
              {
                type: "related-work.enqueue",
                target: work.target,
                key: "continuation-follow-up",
                text: "Finish the review after the parent's provider turn ended",
              },
            ]),
          };
        });
        const { parentId, childId, task } = yield* seed("child-work-continuation", workspaceRoot);
        yield* worker.drain();
        yield* awaitProviderTurn(parentId, task.runId);
        yield* provider.finish(task.runId, "completed");
        yield* awaitRunStatus(parentId, task.runId, "completed", 0);
        yield* worker.drain();
        const record = yield* continuations.findByRun(parentId, task.runId);
        assert.isNotNull(record);
        const claim = yield* continuations.claim({
          observationId: record!.observation.observationId,
          workerId: "child-work-fixture",
        });
        assert.isNotNull(claim);
        yield* orchestrator.processThreadContinuation(claim!);
        const child = yield* orchestrator.getThreadProjection(childId);
        const execution = child.runs.find(
          (run) => run.policyWork?.key === "continuation-follow-up",
        )!;
        assert.strictEqual(execution.status, "queued");
        assert.strictEqual(execution.delegatedTaskId, task.id);
        assert.strictEqual(execution.policyWork?.commandId, claim!.commandId);
        assert.strictEqual((yield* orchestrator.getThreadProjection(parentId)).runs.length, 1);
        assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
        assert.strictEqual(
          (yield* continuations.get(claim!.observation.observationId))?.receipt?.outcome,
          "complete",
        );
        const replay = yield* orchestrator.processThreadContinuation(claim!).pipe(Effect.flip);
        assert.strictEqual(replay._tag, "ThreadPolicyRefusal");
        if (replay._tag === "ThreadPolicyRefusal") {
          assert.strictEqual(replay.reason, "stale-decision");
        }
        assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
        assert.strictEqual(decisions, 1);
      }),
    ),
);
it.effect.each(["follow-up", "initial", "initial-unloaded"] as const)(
  "interrupts the exact %s policy attempt after atomic commit and preserves user work",
  (execution) =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const domains = yield* DomainStore.DomainStore;
        const sink = yield* EventSink.EventSinkV2;
        const initial = execution !== "follow-up";
        const count = initial ? 2 : 3;
        const active = yield* seedActivePolicyExecution(
          "child-work-interrupt",
          provider,
          undefined,
          initial ? "initial" : "follow-up",
        );
        const user = send(
          active.childId,
          "child-work:interrupt-user",
          "Keep the next user request",
        );
        yield* orchestrator.dispatch(user);
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const userRun = before.runs.find((run) => run.userMessageId === user.messageId)!;
        const command = send(
          active.parentId,
          "child-work:interrupt",
          initial ? "interrupt-initial" : "interrupt",
        );
        const committed = yield* orchestrator.dispatch(command);
        const accepted = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          accepted.runs.find((run) => run.id === active.run.id)?.status,
          "running",
        );
        assert.deepEqual(
          accepted.runs.find((run) => run.id === userRun.id),
          userRun,
        );
        assert.isFalse(accepted.turnItems.some((item) => item.type === "run_interrupt_request"));
        const notices = accepted.turnItems.flatMap((item) =>
          item.type === "system_notice" && item.policyInterrupt !== undefined
            ? [item.policyInterrupt]
            : [],
        );
        assert.lengthOf(notices, 1);
        assert.strictEqual(notices[0]?.attemptId, active.attempt.id);
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count });
        const observations = yield* domains.readCommitted(identity(active.parentId));
        assert.strictEqual(observations.at(-1)?.coreSequence, committed.sequence);
        const replay = yield* orchestrator.dispatch(command);
        assert.isTrue(replay.replayed);
        assert.strictEqual(replay.sequence, committed.sequence);
        if (execution === "initial-unloaded") {
          yield* Scope.close(active.scope, Exit.void);
          assert.deepEqual(
            (yield* orchestrator.getThreadPolicy({ threadId: active.parentId })).availability,
            { available: false, reason: "unavailable" },
          );
        }
        const afterSequence = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", afterSequence);
        const calls = yield* Ref.get(provider.exactCalls);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0]?.runId, active.run.id);
        assert.strictEqual(calls[0]?.attemptId, active.attempt.id);
        assert.strictEqual(calls[0]?.providerTurnId, active.providerTurn.id);
        assert.strictEqual(calls[0]?.nativeTurnId, active.providerTurn.nativeTurnRef?.nativeId);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        const after = yield* orchestrator.getThreadProjection(active.childId);
        assert.lengthOf(
          after.turnItems.filter(
            (item) => item.type === "system_notice" && item.policyInterrupt !== undefined,
          ),
          1,
        );
        assert.strictEqual(
          after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
          "interrupted",
        );
        const retained = after.runs.find((run) => run.id === userRun.id);
        assert.strictEqual(retained?.userMessageId, user.messageId);
        assert.include(["queued", "starting", "running"], retained?.status);
        assert.notStrictEqual(retained?.queueHeld, true);
        assert.strictEqual(
          after.messages.find((message) => message.id === user.messageId)?.text,
          user.text,
        );
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count });
      }).pipe(Effect.provide(layerRuntime("child-work-interrupt", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer into a policy attempt makes a later exact interrupt refused", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider({ steers: true });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const active = yield* seedActivePolicyExecution("child-work-steered", provider);
      const userSteer = steer(
        active.childId,
        "child-work:steer",
        "Actually, keep going and add tests",
        active.run.id,
      );
      yield* orchestrator.dispatch(userSteer);
      yield* worker.drain();
      const steered = yield* orchestrator.getThreadProjection(active.childId);
      const steeredRun = steered.runs.find((run) => run.id === active.run.id)!;
      assert.strictEqual(steeredRun.status, "running");
      assert.strictEqual(steeredRun.activeAttemptId, active.attempt.id);
      assert.strictEqual(steeredRun.userMessageId, active.run.userMessageId);
      assert.strictEqual(steeredRun.policyWork, undefined);
      const steers = yield* Ref.get(provider.steerCalls);
      assert.lengthOf(steers, 1);
      assert.deepInclude(steers[0], {
        runId: active.run.id,
        providerTurnId: active.providerTurn.id,
      });
      assert.strictEqual(steers[0]?.message.text, userSteer.text);
      const command = send(active.parentId, "child-work:steered-interrupt", "interrupt");
      const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadPolicyRefusal");
      if (error._tag === "ThreadPolicyRefusal") assert.strictEqual(error.reason, "refused");
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), steered);
      assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 2 });
      yield* worker.drain();
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(active.childId)).runs.find(
          (run) => run.id === active.run.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerRuntime("child-work-steered", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer releases the initial execution but keeps its key reserved", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider({ steers: true });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution(
        "child-work-initial-steered",
        provider,
        undefined,
        "initial",
      );
      yield* orchestrator.dispatch(
        steer(
          active.childId,
          "child-work:initial-steer",
          "Keep going and add tests",
          active.run.id,
        ),
      );
      yield* worker.drain();
      const steered = yield* orchestrator.getThreadProjection(active.childId);
      const steeredRun = steered.runs.find((run) => run.id === active.run.id);
      assert.strictEqual(steeredRun?.status, "running");
      assert.strictEqual(steeredRun?.policyWork, undefined);

      const collision = send(active.parentId, "child-work:steered-collision", "enqueue-initial");
      const result = yield* orchestrator.dispatch(collision).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result), "The policy reused the released initial key.");
      if (Result.isFailure(result)) {
        assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
        if (result.failure._tag === "ThreadPolicyRefusal")
          assert.strictEqual(result.failure.reason, "invalid-decision");
      }
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), steered);
    }).pipe(Effect.provide(layerRuntime("child-work-initial-steered", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer after an exact interrupt is queued leaves the turn running", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider({ steers: true });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution("child-work-steered-late", provider);
      const command = send(active.parentId, "child-work:late-interrupt", "interrupt");
      yield* orchestrator.dispatch(command);
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      const userSteer = steer(
        active.childId,
        "child-work:late-steer",
        "Wait, add tests first",
        active.run.id,
      );
      yield* orchestrator.dispatch(userSteer);
      const steered = yield* orchestrator.getThreadProjection(active.childId);
      assert.strictEqual(
        steered.runs.find((run) => run.id === active.run.id)?.policyWork,
        undefined,
      );
      yield* worker.drain();
      const steers = yield* Ref.get(provider.steerCalls);
      assert.lengthOf(steers, 1);
      assert.deepInclude(steers[0], {
        runId: active.run.id,
        providerTurnId: active.providerTurn.id,
      });
      assert.strictEqual(steers[0]?.message.text, userSteer.text);
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      const after = yield* orchestrator.getThreadProjection(active.childId);
      const run = after.runs.find((candidate) => candidate.id === active.run.id)!;
      assert.strictEqual(run.status, "running");
      assert.strictEqual(
        after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
        "running",
      );
      assert.strictEqual(
        after.messages.find((message) => message.id === userSteer.messageId)?.text,
        userSteer.text,
      );
    }).pipe(Effect.provide(layerRuntime("child-work-steered-late", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "rolls the exact interruption marker, effect, and domain state back with a failed receipt",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const domains = yield* DomainStore.DomainStore;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-rollback", provider);
        const parent = yield* orchestrator.getThreadProjection(active.parentId);
        const child = yield* orchestrator.getThreadProjection(active.childId);
        const state = yield* domains.inspect(identity(active.parentId));
        const command = send(active.parentId, "child-work:interrupt-receipt-fails", "interrupt");
        yield* sql`CREATE TRIGGER refuse_child_interrupt_receipt BEFORE INSERT
        ON orchestration_command_receipts WHEN NEW.command_id = 'child-work:interrupt-receipt-fails'
        BEGIN SELECT RAISE(ABORT, 'fixture interrupt receipt failure'); END`;
        assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(command).pipe(Effect.result)));
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.parentId), parent);
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), child);
        assert.deepEqual(yield* domains.inspect(identity(active.parentId)), state);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
        yield* worker.drain();
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        yield* sql`DROP TRIGGER refuse_child_interrupt_receipt`;
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", 0);
        assert.lengthOf(yield* Ref.get(provider.exactCalls), 1);
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-rollback", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("steering while the adapter is about to interrupt revokes the accepted request", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const provider = yield* makeControlledProvider({
      beforeExact: Deferred.succeed(reached, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      ),
      steers: true,
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution("child-work-interrupt-race", provider);
      yield* orchestrator.dispatch(send(active.parentId, "child-work:interrupt-race", "interrupt"));
      const executing = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(reached);
      const user = steer(
        active.childId,
        "child-work:race-steer",
        "Finish the tests first",
        active.run.id,
      );
      yield* orchestrator.dispatch(user);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(executing);
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(active.childId);
      assert.strictEqual(after.runs.find((run) => run.id === active.run.id)?.status, "running");
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      assert.deepInclude((yield* Ref.get(provider.steerCalls))[0], { runId: active.run.id });
      assert.strictEqual(
        after.messages.find((message) => message.id === user.messageId)?.text,
        user.text,
      );
    }).pipe(Effect.provide(layerRuntime("child-work-interrupt-race", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a failed exact provider interruption does not falsely settle work or invoke generic Stop",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider({ failExact: true });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-failed", provider);
        const user = send(
          active.childId,
          "child-work:failed-user",
          "Keep waiting for this request",
        );
        yield* orchestrator.dispatch(user);
        const command = send(active.parentId, "child-work:interrupt-failed", "interrupt");
        yield* orchestrator.dispatch(command);
        const accepted = yield* orchestrator.getThreadProjection(active.childId);
        yield* worker.drain();
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), accepted);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const effects = yield* outbox.listByCommandId(command.commandId);
        const pending = effects.find(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        );
        assert.strictEqual(pending?.status, "pending");
        assert.strictEqual(pending?.attemptCount, 1);
        assert.isFalse(accepted.turnItems.some((item) => item.type === "run_interrupt_result"));
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-failed", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("refuses active interruption when the live provider has no exact-turn capability", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider({ supportsExact: false });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const domains = yield* DomainStore.DomainStore;
      const active = yield* seedActivePolicyExecution("child-work-interrupt-unsupported", provider);
      const parent = yield* orchestrator.getThreadProjection(active.parentId);
      const child = yield* orchestrator.getThreadProjection(active.childId);
      const command = send(active.parentId, "child-work:interrupt-unsupported", "interrupt");
      const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "ThreadPolicyRefusal");
      if (failure._tag === "ThreadPolicyRefusal") assert.strictEqual(failure.reason, "unavailable");
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.parentId), parent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), child);
      assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 2 });
      assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
    }).pipe(
      Effect.provide(layerRuntime("child-work-interrupt-unsupported", undefined, provider.layer)),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a complete continuation interrupts the exact active child from its durable observation",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const continuations = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
        const domains = yield* DomainStore.DomainStore;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        let decisions = 0;
        const active = yield* seedActivePolicyExecution(
          "child-work-interrupt-continuation",
          provider,
          (input) => {
            decisions++;
            const work = input.relatedWork?.find((entry) => entry.target.key === "review");
            const execution = work?.executions.find((entry) => entry.key === "follow-up");
            if (work === undefined || execution?.active === undefined)
              return { type: "refused", reason: "invalid-request" };
            return {
              type: "complete",
              plan: plan(decodeState(input.snapshot.state).count + 1, [
                {
                  type: "related-work.interrupt",
                  target: work.target,
                  key: execution.key,
                  runId: execution.runId,
                  ...execution.active,
                },
              ]),
            };
          },
        );
        const parent = yield* orchestrator.getThreadProjection(active.parentId);
        const source = parent.runs.find((run) => run.id !== active.parentRunId)!;
        const afterSequence = yield* sink.latestSequence({ threadId: active.parentId });
        yield* provider.finish(active.parentRunId, "completed");
        yield* awaitRunStatus(active.parentId, active.parentRunId, "completed", afterSequence);
        yield* worker.drain();
        yield* awaitRunStatus(active.parentId, source.id, "starting", afterSequence);
        yield* worker.drain();
        yield* awaitProviderTurn(active.parentId, source.id);
        yield* provider.finish(source.id, "completed");
        yield* awaitRunStatus(active.parentId, source.id, "completed", afterSequence);
        yield* worker.drain();
        const record = yield* continuations.findByRun(active.parentId, source.id);
        assert.isNotNull(record);
        const claim = yield* continuations.claim({
          observationId: record!.observation.observationId,
          workerId: "child-interrupt-continuation",
        });
        assert.isNotNull(claim);
        yield* orchestrator.processThreadContinuation(claim!);
        const effects = yield* outbox.listByCommandId(claim!.commandId);
        const interrupt = effects.find(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        );
        assert.isDefined(interrupt);
        if (interrupt?.request.type === "provider-turn.interrupt-exact") {
          assert.strictEqual(interrupt.request.target.attemptId, active.attempt.id);
          assert.strictEqual(interrupt.request.target.sourceCommandId, claim!.commandId);
        }
        assert.strictEqual(
          (yield* continuations.get(claim!.observation.observationId))?.receipt?.outcome,
          "complete",
        );
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(active.parentId)).runs.length,
          2,
        );
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
        const beforeInterrupt = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", beforeInterrupt);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const replay = yield* orchestrator.processThreadContinuation(claim!).pipe(Effect.flip);
        assert.strictEqual(replay._tag, "ThreadPolicyRefusal");
        if (replay._tag === "ThreadPolicyRefusal")
          assert.strictEqual(replay.reason, "stale-decision");
        assert.strictEqual(decisions, 1);
      }).pipe(
        Effect.provide(
          layerRuntime("child-work-interrupt-continuation", undefined, provider.layer),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("refuses a plan that would open more owned children than the snapshot can hold", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    let creates = 0;
    const createMany = (input: FeatureThreadRoutingInput): ReturnType<typeof route> => ({
      type: "augment",
      plan: plan(
        decodeState(input.snapshot.state).count + 1,
        Array.from({ length: creates }, (_, index) => ({
          type: "related-work.create" as const,
          key: `review-${index}`,
          task: "Review the change",
        })),
      ),
    });
    yield* activate(createMany);
    yield* createProject();

    creates = 32;
    const crowded = create("child-work-crowded");
    const refusal = yield* orchestrator.dispatch(crowded).pipe(Effect.flip);
    assert.strictEqual(refusal._tag, "ThreadPolicyRefusal");
    if (refusal._tag === "ThreadPolicyRefusal")
      assert.strictEqual(refusal.reason, "invalid-decision");
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(crowded.commandId)));
    const missing = yield* orchestrator.getThreadProjection(crowded.threadId).pipe(Effect.flip);
    assert.strictEqual(missing._tag, "OrchestratorProjectionError");

    creates = 31;
    const full = create("child-work-full");
    yield* orchestrator.dispatch(full);
    const parent = yield* orchestrator.getThreadProjection(full.threadId);
    assert.strictEqual(parent.subagents.length, 31);
    creates = 0;
    const followUp = send(full.threadId, "child-work-full:follow", "Keep reviewing");
    yield* orchestrator.dispatch(followUp);
    assert.strictEqual(
      (yield* orchestrator.getThreadProjection(full.threadId)).subagents.length,
      31,
    );
  }).pipe(Effect.provide(layerRuntime("child-work-crowded")), Effect.scoped),
);

it.effect(
  "a new request can interrupt an attempt whose earlier exact interrupt failed permanently",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider({ failExactFor: 5 });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-exhausted", provider);
        const first = send(active.parentId, "child-work:interrupt-exhausted", "interrupt");
        yield* orchestrator.dispatch(first);
        const exactEffects = (commandId: CommandId) =>
          outbox
            .listByCommandId(commandId)
            .pipe(
              Effect.map((effects) =>
                effects.filter((effect) => effect.request.type === "provider-turn.interrupt-exact"),
              ),
            );
        for (let attempt = 1; attempt <= 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("1 minutes");
        }
        const exhausted = yield* exactEffects(first.commandId);
        assert.lengthOf(exhausted, 1);
        assert.strictEqual(exhausted[0]?.status, "failed");
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 5);
        const stillRunning = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          stillRunning.runs.find((run) => run.id === active.run.id)?.status,
          "running",
        );

        const second = send(active.parentId, "child-work:interrupt-exhausted-again", "interrupt");
        yield* orchestrator.dispatch(second);
        const fresh = yield* exactEffects(second.commandId);
        assert.lengthOf(fresh, 1);
        assert.strictEqual(fresh[0]?.status, "pending");
        const afterSequence = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", afterSequence);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 6);
        const after = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
          "interrupted",
        );
        assert.lengthOf(
          after.turnItems.filter(
            (item) => item.type === "system_notice" && item.policyInterrupt !== undefined,
          ),
          2,
        );
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-exhausted", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "keeps the key of a released initial execution reserved when its message predates the key fix",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider({ steers: true });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sql = yield* SqlClient.SqlClient;
        const active = yield* seedActivePolicyExecution(
          "child-work-legacy-initial",
          provider,
          undefined,
          "initial",
        );
        // A run created before the key fix derived its message from the creating command, not the key.
        const legacyMessageId = MessageId.make(
          `message:delegated-task:${active.run.policyWork?.commandId}`,
        );
        yield* sql`UPDATE orchestration_v2_projection_messages SET message_id = ${legacyMessageId}
        WHERE message_id = ${active.run.userMessageId}`;
        yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.userMessageId', ${legacyMessageId})
        WHERE run_id = ${active.run.id}`;
        yield* orchestrator.dispatch(
          steer(active.childId, "child-work:legacy-steer", "Keep going", active.run.id),
        );
        yield* worker.drain();
        const steered = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          steered.runs.find((run) => run.id === active.run.id)?.policyWork,
          undefined,
        );

        const collision = send(active.parentId, "child-work:legacy-collision", "enqueue-initial");
        const result = yield* orchestrator.dispatch(collision).pipe(Effect.result);
        assert.isTrue(
          Result.isFailure(result),
          "The policy reused the key reserved for a legacy initial execution.",
        );
        if (Result.isFailure(result)) {
          assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
          if (result.failure._tag === "ThreadPolicyRefusal")
            assert.strictEqual(result.failure.reason, "invalid-decision");
        }
      }).pipe(Effect.provide(layerRuntime("child-work-legacy-initial", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("shows the plugin only the owned executions it can still control", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const seen: Array<Array<{ readonly key: string; readonly status: string }>> = [];
    let round = 0;
    yield* activate((input) => {
      seen.push(
        (input.relatedWork ?? []).flatMap((work) =>
          work.executions.map((execution) => ({
            key: execution.key,
            status: execution.status,
          })),
        ),
      );
      const work = input.relatedWork?.find((entry) => entry.target.key === "review");
      if (input.command.text === "create") {
        return {
          type: "augment",
          plan: plan(1, [
            { type: "related-work.create", key: "review", task: "Review the change" },
          ]),
        };
      }
      if (input.command.text.startsWith("enqueue-") && work !== undefined) {
        return {
          type: "augment",
          plan: plan(decodeState(input.snapshot.state).count + 1, [
            {
              type: "related-work.enqueue",
              target: work.target,
              key: `follow-up-${round++}`,
              text: "Review the follow-up",
            },
          ]),
        };
      }
      return { type: "augment", plan: plan(decodeState(input.snapshot.state).count + 1, []) };
    });
    yield* createProject();
    const created = create("child-work-settled");
    yield* orchestrator.dispatch(created);
    const parentId = created.threadId;
    const childId = (yield* orchestrator.getThreadProjection(parentId)).subagents[0]!
      .childThreadId!;
    for (let index = 0; index < 3; index++) {
      yield* orchestrator.dispatch(
        send(parentId, `child-work:settled-enqueue-${index}`, `enqueue-${index}`),
      );
      const child = yield* orchestrator.getThreadProjection(childId);
      const queued = child.runs.find((run) => run.policyWork?.key === `follow-up-${index}`)!;
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`child-work:settled-cancel-${index}`),
        threadId: childId,
        runId: queued.id,
      });
    }
    const child = yield* orchestrator.getThreadProjection(childId);
    assert.strictEqual(child.runs.filter((run) => run.status === "cancelled").length, 3);
    seen.length = 0;
    yield* orchestrator.dispatch(send(parentId, "child-work:settled-final", "anything-else"));
    const visible = seen.at(-1) ?? [];
    assert.deepEqual(
      visible.filter((execution) => execution.status === "cancelled"),
      [],
      "Settled executions the plugin cannot control were sent to the plugin.",
    );
  }).pipe(Effect.provide(layerRuntime("child-work-settled")), Effect.scoped),
);

it.effect(
  "a user restart with new input releases the initial execution but keeps its key reserved",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const active = yield* seedActivePolicyExecution(
          "child-work-initial-restarted",
          provider,
          undefined,
          "initial",
        );
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const beforeRun = before.runs.find((run) => run.id === active.run.id);
        assert.strictEqual(beforeRun?.policyWork?.key, "initial");
        assert.strictEqual(beforeRun?.policyWork?.origin, "create");
        yield* orchestrator.dispatch({
          ...send(active.childId, "child-work:initial-restart", "Start over with this input"),
          dispatchMode: { type: "restart_active", targetRunId: active.run.id },
        });
        yield* worker.drain();
        const restarted = yield* orchestrator.getThreadProjection(active.childId);
        const restartedRun = restarted.runs.find((run) => run.id === active.run.id);
        assert.notStrictEqual(restartedRun?.activeAttemptId, active.attempt.id);
        assert.strictEqual(restartedRun?.policyWork, undefined);
        assert.strictEqual(
          restarted.messages.find((message) => message.id === beforeRun?.userMessageId)?.text,
          before.messages.find((message) => message.id === beforeRun?.userMessageId)?.text,
        );

        const collision = send(
          active.parentId,
          "child-work:restarted-collision",
          "enqueue-initial",
        );
        const result = yield* orchestrator.dispatch(collision).pipe(Effect.result);
        assert.isTrue(
          Result.isFailure(result),
          "The policy reused the key reserved for the restarted initial execution.",
        );
        if (Result.isFailure(result)) {
          assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
          if (result.failure._tag === "ThreadPolicyRefusal")
            assert.strictEqual(result.failure.reason, "invalid-decision");
        }
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), restarted);
      }).pipe(
        Effect.provide(layerRuntime("child-work-initial-restarted", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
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
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DomainRegistry from "../../plugins/DomainRegistry.ts";
import * as DomainStore from "../../plugins/DomainStore.ts";
import * as ThreadPolicyContinuation from "../../plugins/ThreadPolicyContinuation.ts";
import * as ThreadPolicyContinuationStore from "../../plugins/ThreadPolicyContinuationStore.ts";
import * as ThreadPolicyRegistry from "../../plugins/ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "../../plugins/ThreadPolicyRouting.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { makeControlledProvider } from "./ControlledProvider.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const environmentId = EnvironmentId.make("child-work-environment");
const projectId = ProjectId.make("child-work-project");
export const providerInstanceId = ProviderInstanceId.make("child-work-provider");
const modelSelection = { instanceId: providerInstanceId, model: "child-work-model" };
const State = Schema.Struct({ count: Schema.Int });
export const decodeState = Schema.decodeUnknownSync(State);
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

export function layerRuntime(
  name: string,
  afterDecision?: () => Effect.Effect<void>,
  adapters: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2> = providerLayer,
  wrapEventSink?: (sink: EventSink.EventSinkV2Shape) => EventSink.EventSinkV2Shape,
  databasePath?: string,
) {
  const database =
    databasePath === undefined
      ? SqlitePersistence.layerMemory
      : SqlitePersistence.layerFromPath(databasePath).pipe(
          Layer.provide(NodeServices.layer),
          Layer.orDie,
        );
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
    useRealThreadManagement: true,
    ...(wrapEventSink === undefined ? {} : { wrapEventSink }),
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

export const plan = (
  count: number,
  intents: ReadonlyArray<FeatureHostIntent>,
): FeatureDomainPlan => ({
  state: { count },
  events: [{ localId: "decided", version: 1, payload: { count } }],
  intents,
  jobs: [],
  result: null,
});

export const route = (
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

export const routeInitial = (input: FeatureThreadRoutingInput) =>
  route(input, undefined, "initial");

export const activate = Effect.fn("ThreadPolicyChildWork.integration.activate")(function* (
  routing: NonNullable<FeatureThreadKindImplementation["routing"]> = route,
  continuation: NonNullable<FeatureThreadKindImplementation["continuation"]> = () => ({
    type: "refused",
    reason: "unsupported",
  }),
  format: FeaturePluginRelease["format"] = 10,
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

export const createProject = Effect.fn("ThreadPolicyChildWork.integration.createProject")(
  function* (workspaceRoot = "/fixture") {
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
  },
);

export const create = (id: string): Extract<OrchestrationV2Command, { type: "thread.create" }> => ({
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

export const send = (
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

export const identity = (threadId: ThreadId) => ({
  pluginId: release.pluginId,
  domainId: domain.declaration.localId,
  scope: { environmentId, projectId, threadId },
});

export const seed = Effect.fn("ThreadPolicyChildWork.integration.seed")(function* (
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

export const settleRun = Effect.fn("ThreadPolicyChildWork.integration.settleRun")(function* (
  threadId: ThreadId,
  runId: RunId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs.find((entry) => entry.id === runId)!;
  const now = yield* DateTime.now;
  const events: OrchestrationV2DomainEvent[] = [
    ...projection.turnItems
      .filter((item) => item.runId === run.id && item.type === "user_message")
      .map((item) => ({
        type: "turn-item.updated" as const,
        id: EventId.make(`child-work:read:${item.id}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...item, status: "completed" as const, completedAt: now, updatedAt: now },
      })),
    ...projection.nodes
      .filter((node) => node.runId === run.id && node.kind !== "subagent")
      .map((node) => ({
        type: "node.updated" as const,
        id: EventId.make(`child-work:node:${node.id}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...node, status: "completed" as const, completedAt: now },
      })),
    {
      type: "run.updated",
      id: EventId.make(`child-work:terminal:${run.id}`),
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: run.startedAt ?? now, completedAt: now },
    },
  ];
  yield* sink.writeWithEffects({
    commandId: CommandId.make(`child-work:terminal:${run.id}`),
    events,
    effects: [],
  });
});

export const awaitRunStatus = Effect.fn("ThreadPolicyChildWork.integration.awaitRunStatus")(
  function* (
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
  },
);

export const awaitProviderTurn = Effect.fn("ThreadPolicyChildWork.integration.awaitProviderTurn")(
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

export const seedActivePolicyExecution = Effect.fn("ThreadPolicyChildWork.integration.seedActive")(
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

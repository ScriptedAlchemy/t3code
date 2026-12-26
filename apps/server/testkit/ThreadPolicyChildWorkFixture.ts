import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPolicyWorkTarget } from "@t3tools/contracts/threadPolicy";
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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as ThreadPolicyContinuation from "../src/plugins/ThreadPolicyContinuation.ts";
import * as ThreadPolicyApprovalStore from "../src/plugins/ThreadPolicyApprovalStore.ts";
import * as ThreadPolicyContinuationStore from "../src/plugins/ThreadPolicyContinuationStore.ts";
import * as ThreadPolicyRegistry from "../src/plugins/ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "../src/plugins/ThreadPolicyRouting.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const environmentId = EnvironmentId.make("child-work-environment");
const projectId = ProjectId.make("child-work-project");
export const providerInstanceId = ProviderInstanceId.make("child-work-provider");
const modelSelection = { instanceId: providerInstanceId, model: "child-work-model" };
const State = Schema.Struct({ count: Schema.Int });
export const decodeState = Schema.decodeUnknownSync(State);
const declaration = {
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
} as const satisfies FeatureThreadKindDeclaration;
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
  format: 29,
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
const providerLayer = ProviderAdapterRegistry.layerSingle({
  instanceId: providerInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Unexpected provider session"),
});

export function layerRuntime(
  name: string,
  afterDecision?: () => Effect.Effect<void>,
  adapters: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2> = providerLayer,
  databasePath?: string,
  options?: {
    readonly afterContinuation?: Effect.Effect<void>;
    readonly continueThreadsAfterServerUpdate?: boolean;
    readonly providerInstances?: ProviderReplayHarness.ProviderReplayLayerOptions["providerInstances"];
  },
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
  const commitHooks = Layer.effect(
    EventSink.FeatureCommitHooks,
    Effect.gen(function* () {
      return EventSink.FeatureCommitHooks.of({
        approvals: yield* ThreadPolicyApprovalStore.ThreadPolicyApprovalStore,
        continuations: yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore,
      });
    }),
  ).pipe(
    Layer.provideMerge(
      Layer.merge(continuationStore, ThreadPolicyApprovalStore.layer.pipe(Layer.provide(database))),
    ),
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
  const runtime = ProviderReplayHarness.layerWithRegistry({ name }, adapters, {
    databaseLayer: database,
    runEffectWorker: false,
    ...(options?.continueThreadsAfterServerUpdate === undefined
      ? {}
      : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
    settings: {
      providerInstances: {
        [providerInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    },
    ...(options?.providerInstances === undefined
      ? {}
      : { providerInstances: options.providerInstances }),
  });
  const afterContinuation = options?.afterContinuation;
  const instrumented =
    afterContinuation === undefined
      ? runtime
      : runtime.pipe(
          Layer.updateService(ThreadPolicyContinuation.ThreadPolicyContinuation, (service) => ({
            ...service,
            prepare: (input) => service.prepare(input).pipe(Effect.tap(afterContinuation)),
          })),
        );
  return instrumented.pipe(
    Layer.provideMerge(
      Layer.mergeAll(features, stores, routing, continuation, commitHooks, environment, database),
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

export const activate = Effect.fn("ThreadPolicyChildWork.integration.activate")(function* (
  routing: NonNullable<FeatureThreadKindImplementation["routing"]> = route,
  continuation: NonNullable<FeatureThreadKindImplementation["continuation"]> = () => ({
    type: "refused",
    reason: "unsupported",
  }),
  format: Exclude<FeaturePluginRelease["format"], 1 | 2 | 29> | 29 = 29,
  maxContinuations = 2,
) {
  const activeKind = {
    ...declaration,
    continuation: { ...declaration.continuation, maxContinuations },
  };
  const activeRelease: FeaturePluginRelease =
    format === 29
      ? { ...release, format, threadKinds: [activeKind] }
      : { ...release, format, threadKinds: [activeKind] };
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
      implementation: { declaration: activeKind, config: Schema.Struct({}), routing, continuation },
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

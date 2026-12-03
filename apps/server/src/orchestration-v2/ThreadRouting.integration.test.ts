import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import {
  defineFeatureDomainCommand,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
} from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type {
  FeatureThreadKindDeclaration,
  FeatureThreadKindImplementation,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainRegistry from "../plugins/DomainRegistry.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "../plugins/ThreadPolicyRouting.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const environmentId = EnvironmentId.make("routing-environment");
const projectId = ProjectId.make("routing-project");
const providerInstanceId = ProviderInstanceId.make("routing-provider");
const modelSelection = { instanceId: providerInstanceId, model: "routing-model" };
const State = Schema.Struct({ count: Schema.Int });
const decodeState = Schema.decodeUnknownSync(State);
const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "plugin", localId: "augment", contractVersion: "1", domainId: "routing" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
};
const domain: FeatureDomainImplementation = {
  declaration: {
    localId: "routing",
    stateVersion: 1,
    commands: [{ localId: "inspect", version: "1" }],
    events: [{ localId: "routed", version: 1 }],
    tasks: [],
  },
  state: State,
  initialState: { count: 0 },
  commands: [
    defineFeatureDomainCommand({
      localId: "inspect",
      version: "1",
      input: Schema.Null,
      output: State,
      error: Schema.Never,
      decide: ({ snapshot }) =>
        Result.succeed({
          state: snapshot.state,
          events: [],
          intents: [],
          jobs: [],
          result: snapshot.state,
        }),
    }),
  ],
  events: [{ localId: "routed", version: 1, payload: State }],
  tasks: [],
};
const release: FeaturePluginRelease = {
  format: 8,
  pluginId: "example/thread-routing",
  releaseId: "routing-v1",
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

function layerRuntime(name: string) {
  // Share one connection inside the graph; Effect.provide isolates each test.
  const database = SqlitePersistence.layerMemory;
  const environment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const stores = Layer.mergeAll(
    DomainStore.layer,
    ProjectionStore.layer,
    CommandReceiptStore.layer,
  ).pipe(Layer.provide(Layer.merge(database, NodeCrypto.layer)));
  const features = Layer.merge(DomainRegistry.layer, ThreadPolicyRegistry.layer);
  const routing = ThreadPolicyRouting.layer.pipe(
    Layer.provide(Layer.mergeAll(features, stores, environment)),
  );
  return ProviderReplayHarness.layerWithRegistry({ name }, providerLayer, {
    databaseLayer: database,
    runEffectWorker: false,
    runContinuationWorker: false,
  }).pipe(Layer.provideMerge(Layer.mergeAll(features, stores, routing, environment)));
}

const createProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make("routing:project");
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
          title: "Routing",
          workspaceRoot: "/fixture",
        },
        state: { project: undefined, workspaceOwner: undefined },
        eventId: EventId.make("routing:project"),
        now,
      }),
    ),
  });
});

const activate = Effect.fn("ThreadRouting.integration.activate")(function* (
  routing: NonNullable<FeatureThreadKindImplementation["routing"]>,
  isCurrent: () => boolean = () => true,
) {
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  const domains = yield* DomainRegistry.DomainRegistry;
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
  yield* domains
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      domain,
      isAdmitted: isCurrent,
    })
    .pipe(Scope.provide(scope));
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: { declaration, config: Schema.Struct({}), routing },
      isCurrent,
    })
    .pipe(Scope.provide(scope));
  yield* registry.finish;
  return scope;
});

const create = (id: string): Extract<OrchestrationV2Command, { type: "thread.create" }> => ({
  type: "thread.create",
  commandId: CommandId.make(`${id}:create`),
  threadId: ThreadId.make(id),
  projectId,
  createdBy: "user",
  creationSource: "web",
  title: "Thread routing integration",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  policySelection: selection,
  initialMessage: {
    messageId: MessageId.make(`${id}:message`),
    text: "Review the change",
    attachments: [],
  },
});

const identity = (threadId: ThreadId) => ({
  pluginId: release.pluginId,
  domainId: domain.declaration.localId,
  scope: { environmentId, projectId, threadId },
});

const routedPlan = (count: number): FeatureDomainPlan => ({
  state: { count },
  events: [{ localId: "routed", version: 1, payload: { count } }],
  intents: [],
  jobs: [],
  result: null,
});

it.effect("refuses a queued edit its policy would have refused and keeps the queued text", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* DomainStore.DomainStore;
    const routedTexts: string[] = [];
    yield* activate((input) => {
      routedTexts.push(input.command.text);
      return input.command.text.includes("forbidden")
        ? { type: "refused", reason: "unsupported" }
        : { type: "augment", plan: routedPlan(decodeState(input.snapshot.state).count + 1) };
    });
    yield* createProject;
    const command = create("routing-queued-edit");
    yield* orchestrator.dispatch(command);
    const first = (yield* orchestrator.getThreadProjection(command.threadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("routing-queued-edit:queue"),
      threadId: command.threadId,
      messageId: MessageId.make("routing-queued-edit:queued"),
      text: "A harmless queued turn",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "queue_after_active" },
    });
    const queued = (yield* orchestrator.getThreadProjection(command.threadId)).runs.find(
      (run) => run.id !== first.id && run.status === "queued",
    )!;
    assert.isDefined(queued);
    const refused = yield* orchestrator
      .dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("routing-queued-edit:edit"),
        threadId: command.threadId,
        runId: queued.id,
        text: "A forbidden replacement",
      })
      .pipe(Effect.flip);
    assert.strictEqual(refused._tag, "ThreadPolicyRefusal");
    if (refused._tag === "ThreadPolicyRefusal") assert.strictEqual(refused.reason, "refused");
    assert.deepEqual(routedTexts, [
      "Review the change",
      "A harmless queued turn",
      "A forbidden replacement",
    ]);
    const after = yield* orchestrator.getThreadProjection(command.threadId);
    assert.strictEqual(
      after.messages.find((message) => message.runId === queued.id)?.text,
      "A harmless queued turn",
    );
    assert.strictEqual(after.runs.find((run) => run.id === queued.id)?.status, "queued");
    assert.deepEqual((yield* store.inspect(identity(command.threadId)))?.state, { count: 2 });

    // An edit the policy accepts commits together with its domain plan.
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("routing-queued-edit:accepted"),
      threadId: command.threadId,
      runId: queued.id,
      text: "A better harmless turn",
    });
    const accepted = yield* orchestrator.getThreadProjection(command.threadId);
    assert.strictEqual(
      accepted.messages.find((message) => message.runId === queued.id)?.text,
      "A better harmless turn",
    );
    assert.deepEqual((yield* store.inspect(identity(command.threadId)))?.state, { count: 3 });
  }).pipe(Effect.provide(layerRuntime("thread-routing-queued-edit")), Effect.scoped),
);

it.effect("refuses owned work during preparation, then commits it with a ready parent", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* DomainStore.DomainStore;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const observedStatuses: string[] = [];
    const scope = yield* activate((input) => {
      observedStatuses.push(input.parent.status);
      assert.isTrue(Object.isFrozen(input));
      assert.isTrue(Object.isFrozen(input.snapshot.state));
      assert.strictEqual(input.phase, "after-message-plan");
      const count = decodeState(input.snapshot.state).count + 1;
      return {
        type: "augment",
        plan: {
          state: { count },
          events: [{ localId: "routed", version: 1, payload: { count } }],
          intents: [
            { type: "notice.publish", text: "Review scheduled" },
            { type: "related-work.create", key: "review", task: "Review the parent change" },
          ],
          jobs: [],
          result: null,
        },
      };
    });
    yield* createProject;
    const command = create("routing-owned");
    const preparing = {
      ...command,
      initialMessage: {
        ...command.initialMessage!,
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      },
    } satisfies OrchestrationV2Command;
    const refused = yield* orchestrator.dispatch(preparing).pipe(Effect.flip);
    assert.strictEqual(refused._tag, "ThreadPolicyRefusal");
    if (refused._tag === "ThreadPolicyRefusal")
      assert.strictEqual(refused.reason, "invalid-decision");
    assert.deepEqual(observedStatuses, ["preparing"]);
    assert.isNull(yield* projections.findThread(command.threadId));
    assert.isNull(yield* store.inspect(identity(command.threadId)));
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
    assert.isEmpty(yield* outbox.listByCommandId(command.commandId));

    const result = yield* orchestrator.dispatch(command);
    const parent = yield* orchestrator.getThreadProjection(command.threadId);
    assert.strictEqual(parent.runs.length, 1);
    assert.strictEqual(parent.subagents.length, 1);
    const work = parent.subagents[0]!;
    assert.strictEqual(work.runId, parent.runs[0]!.id);
    assert.strictEqual(work.parentNodeId, parent.runs[0]!.rootNodeId);
    assert.deepEqual(work.policyOwnership, {
      pluginId: release.pluginId,
      domainId: "routing",
      kindLocalId: "review",
      kindContractVersion: "1",
      bindingRevision: 1,
      key: "review",
    });
    assert.isNotNull(work.childThreadId);
    const child = yield* orchestrator.getThreadProjection(work.childThreadId!);
    assert.deepEqual(child.thread.policyBinding, BUILTIN_CHAT_POLICY_BINDING);
    assert.strictEqual(child.runs.length, 1);
    assert.strictEqual(child.messages[0]?.text, "Review the parent change");
    const snapshot = yield* store.inspect(identity(command.threadId));
    assert.deepEqual(snapshot?.state, { count: 1 });
    assert.strictEqual(snapshot?.revision, 1);
    const observations = yield* store.readCommitted(identity(command.threadId));
    assert.strictEqual(observations.length, 1);
    assert.strictEqual(observations[0]?.coreSequence, result.sequence);
    const effects = yield* outbox.listByCommandId(command.commandId);
    assert.strictEqual(
      effects.filter((effect) => effect.request.type === "provider-turn.start").length,
      2,
    );
    yield* Scope.close(scope, Exit.void);
    const replay = yield* orchestrator.dispatch(command);
    assert.isTrue(replay.replayed);
    assert.strictEqual(replay.sequence, result.sequence);
    assert.deepEqual(observedStatuses, ["preparing", "starting"]);
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("routing-owned:stop"),
      threadId: command.threadId,
    });
    const stopped = yield* orchestrator.getThreadProjection(command.threadId);
    assert.isTrue(stopped.runs.every((run) => run.status !== "starting"));
    assert.deepEqual(observedStatuses, ["preparing", "starting"]);
  }).pipe(Effect.provide(layerRuntime("thread-routing-owned")), Effect.scoped),
);

it.effect(
  "refuses invalid routing intents atomically and retries the same uncommitted command",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* DomainStore.DomainStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const invalidCases = [
        "duplicate",
        "elevated-mode",
        "missing-provider",
        "self-relation",
      ] as const;
      const command = { ...create("routing-invalid"), runtimeMode: "approval-required" as const };
      let invalid: (typeof invalidCases)[number] | undefined = "duplicate";
      let decisions = 0;
      yield* activate(() => {
        decisions += 1;
        return {
          type: "augment",
          plan: {
            state: { count: 1 },
            events: [{ localId: "routed", version: 1, payload: { count: 1 } }],
            intents: [
              {
                type: "related-work.create",
                key: "review",
                task: "Review",
                ...(invalid === "elevated-mode" ? { runtimeMode: "full-access" as const } : {}),
                ...(invalid === "missing-provider"
                  ? {
                      modelSelection: {
                        instanceId: ProviderInstanceId.make("missing"),
                        model: "missing",
                      },
                    }
                  : {}),
              },
              ...(invalid === "duplicate"
                ? [{ type: "related-work.create" as const, key: "review", task: "Duplicate" }]
                : []),
              ...(invalid === "self-relation"
                ? [
                    {
                      type: "relation.put" as const,
                      localId: "related",
                      targetThreadId: command.threadId,
                    },
                  ]
                : []),
            ],
            jobs: [],
            result: null,
          },
        };
      });
      yield* createProject;
      for (const reason of invalidCases) {
        invalid = reason;
        const refusal = yield* orchestrator.dispatch(command).pipe(Effect.flip);
        assert.strictEqual(refusal._tag, "ThreadPolicyRefusal");
        if (refusal._tag === "ThreadPolicyRefusal")
          assert.strictEqual(refusal.reason, "invalid-decision");
        assert.isNull(yield* projections.findThread(command.threadId));
        assert.isNull(yield* store.inspect(identity(command.threadId)));
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
        assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
      }
      invalid = undefined;
      yield* orchestrator.dispatch(command);
      assert.strictEqual(decisions, invalidCases.length + 1);
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(command.threadId)).subagents.length,
        1,
      );
    }).pipe(Effect.provide(layerRuntime("thread-routing-atomic-refusal")), Effect.scoped),
);

it.effect(
  "does not commit the parent when its policy refuses or closes during the routing decision",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      let live = true;
      let refuse = true;
      yield* activate(
        () => {
          if (refuse) return { type: "refused", reason: "unsupported" };
          live = false;
          const plan: FeatureDomainPlan = {
            state: { count: 1 },
            events: [],
            intents: [],
            jobs: [],
            result: null,
          };
          return { type: "augment", plan };
        },
        () => live,
      );
      yield* createProject;
      const command = create("routing-closed");
      const refused = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "ThreadPolicyRefusal");
      if (refused._tag === "ThreadPolicyRefusal") assert.strictEqual(refused.reason, "refused");
      refuse = false;
      const closed = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(closed._tag, "ThreadPolicyRefusal");
      if (closed._tag === "ThreadPolicyRefusal") assert.strictEqual(closed.reason, "unavailable");
      assert.isNull(yield* projections.findThread(command.threadId));
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
    }).pipe(Effect.provide(layerRuntime("thread-routing-closed")), Effect.scoped),
);

it.effect("does not rerun routing for a stale message follow-up after Stop", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* DomainStore.DomainStore;
    let decisions = 0;
    yield* activate((input) => {
      decisions += 1;
      const count = decodeState(input.snapshot.state).count + 1;
      return {
        type: "augment",
        plan: {
          state: { count },
          events: [{ localId: "routed", version: 1, payload: { count } }],
          intents: [],
          jobs: [],
          result: null,
        },
      };
    });
    yield* createProject;
    const command = create("routing-stopped-follow-up");
    yield* orchestrator.dispatch(command);
    const before = yield* orchestrator.getThreadProjection(command.threadId);
    const run = before.runs[0]!;
    const message = before.messages[0]!;
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("routing-stopped-follow-up:stop"),
      threadId: command.threadId,
    });
    const result = yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("routing-stopped-follow-up:stale"),
      threadId: command.threadId,
      messageId: message.id,
      text: message.text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "queue_after_active" },
      steerFollowUpOfRunId: run.id,
    });
    assert.isTrue(
      result.storedEvents.every(({ event }) => event.type === "thread.metadata-updated"),
    );
    assert.strictEqual(decisions, 1);
    assert.deepEqual((yield* store.inspect(identity(command.threadId)))?.state, { count: 1 });
    assert.strictEqual((yield* orchestrator.getThreadProjection(command.threadId)).runs.length, 1);
  }).pipe(Effect.provide(layerRuntime("thread-routing-stopped-follow-up")), Effect.scoped),
);

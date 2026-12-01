import { assert, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "builtin", localId: "chat", contractVersion: "1" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
};
const otherDeclaration = { ...declaration, localId: "other-review" };
const release: FeaturePluginRelease = {
  format: 7,
  pluginId: "example/thread-policy-integration",
  releaseId: "policy-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  threadKinds: [declaration, otherDeclaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
};
const selection: ThreadPolicySelection = {
  kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: { label: "Review" },
};
const providerInstanceId = ProviderInstanceId.make("policy-test-provider");
const modelSelection = { instanceId: providerInstanceId, model: "policy-test-model" };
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
const layerRuntime = (name: string) =>
  ProviderReplayHarness.layerWithRegistry({ name }, providerLayer, { runEffectWorker: false }).pipe(
    Layer.provideMerge(ThreadPolicyRegistry.layer),
  );

const register = Effect.fn("ThreadPolicy.integration.register")(function* (
  kind: FeatureThreadKindDeclaration,
) {
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: { declaration: kind, config: Schema.Struct({ label: Schema.String }) },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  return scope;
});

const activate = Effect.fn("ThreadPolicy.integration.activate")(function* () {
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
  const scope = yield* register(declaration);
  yield* registry.finish;
  return scope;
});

const create = (
  id: string,
  policySelection?: ThreadPolicySelection,
): Extract<OrchestrationV2Command, { type: "thread.create" }> => ({
  type: "thread.create",
  commandId: CommandId.make(`${id}:create`),
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("thread-policy-project"),
  createdBy: "user",
  creationSource: "web",
  title: "Thread policy integration",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  ...(policySelection === undefined ? {} : { policySelection }),
});

it.effect(
  "keeps selected kinds stable and retains replay, history and Stop when their code unloads",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const scope = yield* activate();
      const ordinary = create("policy-ordinary");
      const custom = create("policy-custom", selection);
      yield* orchestrator.dispatch(ordinary);
      yield* orchestrator.dispatch(custom);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId })).binding,
        BUILTIN_CHAT_POLICY_BINDING,
      );
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: custom.threadId })).binding,
        { ...selection, revision: 1 },
      );

      const rebind = {
        type: "thread.policy.rebind",
        commandId: CommandId.make("policy-ordinary:rebind"),
        threadId: ordinary.threadId,
        expectedBindingRevision: 1,
        selection,
      } satisfies OrchestrationV2Command;
      yield* orchestrator.dispatch(rebind);
      yield* register(otherDeclaration);
      const bound = yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId });
      assert.deepEqual(bound.binding, { ...selection, revision: 2 });
      assert.deepEqual(
        bound.history.entries.map((entry) => entry.binding.revision),
        [2, 1],
      );
      const stale = yield* orchestrator
        .dispatch({
          ...rebind,
          commandId: CommandId.make("policy-ordinary:stale-rebind"),
          selection: BUILTIN_CHAT_POLICY_BINDING,
        })
        .pipe(Effect.flip);
      assert.strictEqual(stale._tag, "ThreadPolicyRefusal");
      if (stale._tag === "ThreadPolicyRefusal") assert.strictEqual(stale.reason, "stale-binding");
      const invalid = yield* orchestrator
        .dispatch({
          ...rebind,
          commandId: CommandId.make("policy-ordinary:invalid-config"),
          expectedBindingRevision: 2,
          selection: { ...selection, config: { label: 4 } },
        })
        .pipe(Effect.flip);
      assert.strictEqual(invalid._tag, "ThreadPolicyRefusal");
      if (invalid._tag === "ThreadPolicyRefusal")
        assert.strictEqual(invalid.reason, "invalid-config");

      yield* Scope.close(scope, Exit.void);
      const unavailable = yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId });
      assert.deepEqual(unavailable.binding, bound.binding);
      assert.deepEqual(unavailable.availability, { available: false, reason: "unavailable" });
      assert.deepEqual(unavailable.history, bound.history);
      assert.isTrue((yield* orchestrator.dispatch(rebind)).replayed);
      const send = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("policy-ordinary:unavailable-send"),
          threadId: ordinary.threadId,
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("policy-ordinary:message"),
          text: "Must wait for the selected policy",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(Effect.flip);
      assert.strictEqual(send._tag, "ThreadPolicyRefusal");
      if (send._tag === "ThreadPolicyRefusal") assert.strictEqual(send.reason, "unavailable");
      assert.isEmpty((yield* orchestrator.getThreadProjection(ordinary.threadId)).messages);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("policy-ordinary:stop"),
        threadId: ordinary.threadId,
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId })).binding,
        bound.binding,
      );
    }).pipe(Effect.provide(layerRuntime("thread-policy-selection")), Effect.scoped),
);

it.effect(
  "refuses busy rebinding and retains Stop and queued cancellation after policy unload",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const scope = yield* activate();
      const command = create("policy-queue", selection);
      const threadId = command.threadId;
      yield* orchestrator.dispatch(command);
      const firstMessage = {
        type: "message.dispatch",
        commandId: CommandId.make("policy-queue:first"),
        threadId,
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("policy-queue:first"),
        text: "Prepare the first turn",
        attachments: [],
        dispatchMode: { type: "defer_start" },
      } satisfies OrchestrationV2Command;
      yield* orchestrator.dispatch(firstMessage);
      yield* orchestrator.dispatch({
        ...firstMessage,
        commandId: CommandId.make("policy-queue:second"),
        messageId: MessageId.make("policy-queue:second"),
        text: "Then run the queued turn",
        dispatchMode: { type: "queue_after_active" },
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const first = before.runs.find((run) => run.status === "preparing");
      const queued = before.runs.find((run) => run.status === "queued");
      assert.isDefined(first);
      assert.isDefined(queued);
      if (first === undefined || queued === undefined) return;
      const busy = yield* orchestrator
        .dispatch({
          type: "thread.policy.rebind",
          commandId: CommandId.make("policy-queue:busy-rebind"),
          threadId,
          expectedBindingRevision: 1,
          selection: BUILTIN_CHAT_POLICY_BINDING,
        })
        .pipe(Effect.flip);
      assert.strictEqual(busy._tag, "ThreadPolicyRefusal");
      if (busy._tag === "ThreadPolicyRefusal") assert.strictEqual(busy.reason, "busy");

      yield* Scope.close(scope, Exit.void);
      const releaseRun = yield* orchestrator
        .dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make("policy-queue:release"),
          threadId,
          runId: first.id,
        })
        .pipe(Effect.flip);
      assert.strictEqual(releaseRun._tag, "ThreadPolicyRefusal");
      yield* sink.write({
        events: [
          {
            id: EventId.make("policy-queue:first-cancelled"),
            type: "run.updated",
            threadId,
            runId: first.id,
            occurredAt: first.requestedAt,
            payload: { ...first, status: "cancelled", completedAt: first.requestedAt },
          },
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
      const parked = yield* orchestrator.getThreadProjection(threadId);
      assert.strictEqual(parked.runs.find((run) => run.id === queued.id)?.status, "queued");
      assert.deepEqual(parked.attempts, before.attempts);
      const resume = yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make("policy-queue:resume"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.strictEqual(resume._tag, "ThreadPolicyRefusal");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("policy-queue:stop"),
        threadId,
      });
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      const held = stopped.runs.find((run) => run.id === queued.id);
      assert.strictEqual(held?.status, "queued");
      assert.isTrue(held?.queueHeld);
      assert.deepEqual(stopped.attempts, before.attempts);
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("policy-queue:cancel"),
        threadId,
        runId: queued.id,
      });
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find((run) => run.id === queued.id)
          ?.status,
        "cancelled",
      );
      const policy = yield* orchestrator.getThreadPolicy({ threadId });
      assert.deepEqual(policy.binding, { ...selection, revision: 1 });
      assert.deepEqual(policy.availability, { available: false, reason: "unavailable" });
    }).pipe(Effect.provide(layerRuntime("thread-policy-queue")), Effect.scoped),
);

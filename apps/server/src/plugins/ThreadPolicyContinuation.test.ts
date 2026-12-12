import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type {
  FeatureThreadContinuationObservation,
  FeatureThreadContinuationReadyDecision,
  FeatureThreadKindDeclaration,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as ThreadPolicyContinuation from "./ThreadPolicyContinuation.ts";
import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

const environmentId = EnvironmentId.make("continuation-approval-environment");
const stores = Layer.mergeAll(DomainStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerTest = ThreadPolicyContinuation.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      stores,
      DomainRegistry.layer,
      ThreadPolicyRegistry.layer,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  ),
);
const now = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
const State = Schema.Struct({ count: Schema.Int });
const task = {
  localId: "maintain",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 1,
  timeoutMs: 1_000,
  retryDelayMs: 0,
} as const;
const domain: FeatureDomainImplementation = {
  declaration: {
    localId: "review",
    stateVersion: 1,
    commands: [],
    events: [{ localId: "decided", version: 1 }],
    tasks: [task],
  },
  state: State,
  initialState: { count: 0 },
  commands: [],
  events: [{ localId: "decided", version: 1, payload: State }],
  tasks: [
    { ...task, payload: State, error: Schema.Never, run: () => Effect.die("Not dispatched.") },
  ],
};
const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "builtin", localId: "chat", contractVersion: "1" },
  continuation: {
    type: "plugin",
    localId: "review-result",
    contractVersion: "1",
    domainId: "review",
    maxContinuations: 2,
  },
};

const harness = Effect.fn("ThreadPolicyContinuation.test.harness")(function* (
  name: string,
  action: "complete" | "continue" = "continue",
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  const domains = yield* DomainRegistry.DomainRegistry;
  const compiler = yield* ThreadPolicyContinuation.ThreadPolicyContinuation;
  const release: FeaturePluginRelease = {
    format: 14,
    pluginId: `fixture.continuation-approval/${name}`,
    releaseId: "continuation-v1",
    hostApiVersion: "1",
    effectVersion: "4.1.6",
    reactVersion: "19.3.0",
    operations: [],
    contributions: [],
    domains: [domain.declaration],
    threadKinds: [declaration],
    artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
  };
  const binding: ThreadPolicyBinding = {
    kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
    revision: 1,
    configVersion: 1,
    config: {},
  };
  const threadId = ThreadId.make(`${name}:parent`);
  const targetId = ThreadId.make(`${name}:target`);
  const projectId = ProjectId.make(`${name}:project`);
  const providerInstanceId = ProviderInstanceId.make("continuation-approval-provider");
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Continuation approval fixture",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "fixture" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    policyBinding: binding,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  const target = { ...thread, id: targetId };
  for (const value of [thread, target])
    yield* projections.apply({
      id: EventId.make(`${value.id}:created`),
      type: "thread.created",
      threadId: value.id,
      occurredAt: now,
      payload: value,
    });
  let decisions = 0;
  const activate = Effect.fn("ThreadPolicyContinuation.test.activate")(function* (
    generation: string,
    implementation = domain,
  ) {
    const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
      Scope.close(owned, Exit.void),
    );
    yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
    yield* domains
      .register({
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        generation,
        domain: implementation,
      })
      .pipe(Scope.provide(scope));
    yield* registry
      .register({
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        generation,
        isCurrent: () => true,
        implementation: {
          declaration,
          config: Schema.Struct({}),
          continuation: () => {
            decisions++;
            const plan = {
              state: { count: 1 },
              events: [{ localId: "decided", version: 1, payload: { count: 1 } }],
              intents: [
                { type: "notice.publish" as const, text: "Review approved." },
                { type: "relation.put" as const, localId: "source", targetThreadId: targetId },
              ],
              jobs: [
                {
                  localId: task.localId,
                  version: task.version,
                  key: "review-maintenance",
                  serializationKey: "review",
                  payload: { count: 1 },
                },
              ],
              result: null,
            };
            const decision: FeatureThreadContinuationReadyDecision =
              action === "complete"
                ? { type: "complete", plan }
                : { type: "continue", plan, message: { text: "Review the captured result." } };
            return { type: "needs-approval", summary: "Review this result.", decision };
          },
        },
      })
      .pipe(Scope.provide(scope));
    yield* registry.finish;
    return { scope, pin: yield* registry.resolve(binding) };
  });
  const { scope, pin } = yield* activate("generation-1");
  const runId = RunId.make(`${name}:run`);
  const observation: FeatureThreadContinuationObservation = {
    phase: "run-terminal",
    observationId: `${name}:observation`,
    sourceEventId: EventId.make(`${name}:terminal-event`),
    sourceSequence: 4,
    threadId,
    runId,
    attemptId: null,
    checkpointId: null,
    occurredAt: DateTime.formatIso(now),
    status: "completed",
    resultText: "The original result.",
    resultTruncated: false,
    lineage: {
      binding: { kind: binding.kind, configVersion: 1, revision: 1 },
      handler: { localId: "review-result", contractVersion: "1", domainId: "review" },
      originRunId: RunId.make(`${name}:origin`),
      depth: 1,
      maxContinuations: 2,
    },
  };
  return {
    input: {
      pin,
      thread,
      observation,
      commandId: CommandId.make(`${name}:request`),
      coreRevisions: yield* compiler.readRevisions(threadId),
    },
    target,
    scope,
    activate,
    decisions: () => decisions,
    identity: {
      pluginId: release.pluginId,
      domainId: "review",
      scope: { environmentId, projectId, threadId },
    },
  };
});

it.layer(layerTest)("captured continuation approval", (it) => {
  it.effect.each(["complete", "continue"] as const)(
    "recompiles the immutable %s decision without a callback or stored broad revision fence",
    (action) =>
      Effect.gen(function* () {
        const { input, identity, decisions } = yield* harness(`retained-${action}`, action);
        const compiler = yield* ThreadPolicyContinuation.ThreadPolicyContinuation;
        const store = yield* DomainStore.DomainStore;
        const prepared = yield* compiler.prepare(input);
        assert.equal(prepared.type, action);
        if (prepared.type === "refused") return;
        const capture = prepared.plan.approval!.capture;
        assert.isNull(yield* store.inspect(identity));
        yield* store.bumpCoreRevisions([input.thread.id]);
        const resumed = yield* compiler.prepare({
          ...input,
          coreRevisions: yield* compiler.readRevisions(input.thread.id),
          approved: capture,
        });
        assert.equal(resumed.type, action);
        if (resumed.type === "refused") return;
        assert.isUndefined(resumed.plan.approval);
        assert.deepEqual(resumed.plan.write.plan.state, { count: 1 });
        assert.equal(resumed.plan.write.commandId, input.commandId);
        assert.equal(resumed.plan.write.logicalTime, input.observation.occurredAt);
        assert.deepEqual(resumed.plan.write.eventIds, prepared.plan.write.eventIds);
        assert.deepEqual(resumed.plan.write.coreRevisions, [
          { threadId: input.thread.id, revision: 1 },
          { threadId: capture.targets[0]!.threadId, revision: 0 },
        ]);
        assert.lengthOf(resumed.plan.events, 1);
        const event = resumed.plan.events[0];
        assert.equal(event?.type, "turn-item.updated");
        if (event?.type === "turn-item.updated" && event.payload.type === "system_notice")
          assert.equal(event.payload.message, "Review approved.");
        else assert.fail("Expected a review notice");
        assert.lengthOf(resumed.plan.effects, 1);
        const effect = resumed.plan.effects[0]!;
        assert.equal(effect.commandId, input.commandId);
        if (effect.request.type === "plugin.task") {
          assert.equal(effect.request.task.key, "review-maintenance");
          assert.deepEqual(effect.request.task.payload, { count: 1 });
        } else assert.fail("Expected a review maintenance task");
        if (resumed.type === "continue") assert.equal(resumed.text, "Review the captured result.");
        assert.equal(decisions(), 1);
        assert.isNull(yield* store.inspect(identity));
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    "domain",
    "binding",
    "target",
    "parent",
    "command",
    "observation",
    "handler",
    "ceiling",
  ] as const)("refuses changed %s evidence without rerunning the continuation", (changed) =>
    Effect.gen(function* () {
      const { input, target, decisions } = yield* harness(`changed-${changed}`);
      const compiler = yield* ThreadPolicyContinuation.ThreadPolicyContinuation;
      const store = yield* DomainStore.DomainStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const prepared = yield* compiler.prepare(input);
      assert.equal(prepared.type, "continue");
      if (prepared.type === "refused") return;
      const approved = prepared.plan.approval!.capture;
      if (changed === "domain")
        yield* sql.withTransaction(
          store.persist(
            {
              ...prepared.plan.write,
              commandId: `${input.commandId}:external-change`,
              fingerprint: "external-change",
              plan: { ...prepared.plan.write.plan, state: { count: 2 } },
            },
            0,
          ),
        );
      if (changed === "target")
        yield* projections.apply({
          id: EventId.make(`${target.id}:archived`),
          type: "thread.archived",
          threadId: target.id,
          occurredAt: now,
          payload: { ...target, archivedAt: now },
        });
      const result = yield* Effect.result(
        compiler.prepare({
          ...input,
          ...(changed === "parent" ? { thread: { ...input.thread, archivedAt: now } } : {}),
          ...(changed === "binding"
            ? { pin: { ...input.pin, binding: { ...input.pin.binding, revision: 2 } } }
            : {}),
          ...(changed === "command" ? { commandId: `${input.commandId}:different` } : {}),
          ...(changed === "observation"
            ? { observation: { ...input.observation, resultText: "Changed result." } }
            : {}),
          ...(changed === "handler" || changed === "ceiling"
            ? {
                pin: {
                  ...input.pin,
                  continuation: {
                    ...input.pin.continuation!,
                    declaration: {
                      ...input.pin.continuation!.declaration,
                      ...(changed === "handler"
                        ? { localId: "replacement" }
                        : { maxContinuations: 1 }),
                    },
                  },
                },
              }
            : {}),
          approved,
        }),
      );
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result))
        assert.equal(
          result.failure.reason,
          changed === "binding"
            ? "stale-binding"
            : changed === "handler"
              ? "incompatible"
              : "stale-decision",
        );
      assert.equal(decisions(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "requires compatible live code and preserves the decision across activation replacement",
    () =>
      Effect.gen(function* () {
        const { input, scope, activate, decisions } = yield* harness("restored-code");
        const compiler = yield* ThreadPolicyContinuation.ThreadPolicyContinuation;
        const prepared = yield* compiler.prepare(input);
        if (prepared.type === "refused") return assert.fail("Expected a captured continuation.");
        const approved = prepared.plan.approval!.capture;
        yield* Scope.close(scope, Exit.void);
        const missing = yield* Effect.result(compiler.prepare({ ...input, approved }));
        assert.isTrue(Result.isFailure(missing));
        if (Result.isFailure(missing)) assert.equal(missing.failure.reason, "unavailable");
        const replaced = yield* activate("generation-2", {
          ...domain,
          state: Schema.Struct({ count: Schema.Literal(0) }),
        });
        const incompatible = yield* Effect.result(
          compiler.prepare({ ...input, pin: replaced.pin, approved }),
        );
        assert.isTrue(Result.isFailure(incompatible));
        if (Result.isFailure(incompatible))
          assert.equal(incompatible.failure.reason, "incompatible");
        yield* Scope.close(replaced.scope, Exit.void);
        const restored = yield* activate("generation-3");
        const resumed = yield* compiler.prepare({ ...input, pin: restored.pin, approved });
        assert.equal(resumed.type, "continue");
        if (resumed.type === "refused") return;
        assert.isTrue(resumed.plan.isCurrent());
        assert.equal(resumed.plan.write.logicalTime, approved.request.logicalTime);
        assert.equal(decisions(), 1);
      }).pipe(Effect.scoped),
  );
});

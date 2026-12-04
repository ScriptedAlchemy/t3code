import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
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
  FeatureThreadKindDeclaration,
  FeatureThreadRoutingRequest,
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
import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "./ThreadPolicyRouting.ts";

const environmentId = EnvironmentId.make("routing-approval-environment");
const database = SqlitePersistence.layerMemory;
const stores = Layer.mergeAll(DomainStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const features = Layer.mergeAll(DomainRegistry.layer, ThreadPolicyRegistry.layer);
const layerTest = ThreadPolicyRouting.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      stores,
      features,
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
  routing: { type: "plugin", localId: "review-message", contractVersion: "1", domainId: "review" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
};

const harness = Effect.fn("ThreadPolicyRouting.test.harness")(function* (
  name: string,
  format: FeaturePluginRelease["format"] = 15,
  replacement = false,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  const domains = yield* DomainRegistry.DomainRegistry;
  const compiler = yield* ThreadPolicyRouting.ThreadPolicyRouting;
  const release: FeaturePluginRelease = {
    format,
    pluginId: `fixture.routing-approval/${name}`,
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
  const binding: ThreadPolicyBinding = {
    kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
    revision: 1,
    configVersion: 1,
    config: {},
  };
  const threadId = ThreadId.make(`${name}:parent`);
  const targetId = ThreadId.make(`${name}:target`);
  const projectId = ProjectId.make(`${name}:project`);
  const providerInstanceId = ProviderInstanceId.make("routing-approval-provider");
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Routing approval fixture",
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
  const activate = Effect.fn("ThreadPolicyRouting.test.activate")(function* (
    generation: string,
    implementation = domain,
    activeFormat = format,
  ) {
    const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
      Scope.close(owned, Exit.void),
    );
    yield* registry.configure({
      format: 1,
      plugins: [{ enabled: true, release: { ...release, format: activeFormat } }],
    });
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
          routing: () => {
            decisions++;
            return {
              type: "needs-approval",
              summary: "Create a review task.",
              ...(replacement ? { replacement: true as const } : {}),
              plan: {
                state: { count: 1 },
                events: [{ localId: "decided", version: 1, payload: { count: 1 } }],
                intents: [
                  { type: "notice.publish", text: "Review approved." },
                  { type: "relation.put", localId: "source", targetThreadId: targetId },
                  {
                    type: "related-work.create",
                    key: "reviewer",
                    task: "Review this change.",
                    ...(replacement ? { initialExecutionKey: "initial" } : {}),
                  },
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
              },
            };
          },
        },
      })
      .pipe(Scope.provide(scope));
    yield* registry.finish;
    return { scope, pin: yield* registry.resolve(binding) };
  });
  const { scope, pin } = yield* activate("generation-1");
  const command: FeatureThreadRoutingRequest["command"] = {
    commandId: CommandId.make(`${name}:request`),
    messageId: MessageId.make(`${name}:message`),
    text: "Review this change.",
  };
  const parent: FeatureThreadRoutingRequest["parent"] = {
    threadId,
    runId: RunId.make(`${name}:run`),
    nodeId: NodeId.make(`${name}:root`),
    status: "starting",
  };
  const input = {
    pin,
    thread,
    command,
    source: { createdBy: "user", creationSource: "web" } as const,
    parent,
    logicalTime: DateTime.formatIso(now),
    coreRevisions: yield* compiler.readRevisions(threadId),
  };
  return {
    input,
    target,
    scope,
    activate,
    decisions: () => decisions,
    identity: {
      pluginId: release.pluginId,
      domainId: domain.declaration.localId,
      scope: { environmentId, projectId, threadId },
    },
  };
});

it.layer(layerTest)("captured routing approval", (it) => {
  it.effect(
    "recompiles captured work with current stream revisions without rerunning the hook",
    () =>
      Effect.gen(function* () {
        const { input, identity, decisions } = yield* harness("retained-plan");
        const compiler = yield* ThreadPolicyRouting.ThreadPolicyRouting;
        const store = yield* DomainStore.DomainStore;
        const prepared = yield* compiler.prepare(input);
        assert.isDefined(prepared.approval);
        const capture = prepared.approval!.capture;
        assert.isNull(yield* store.inspect(identity));
        yield* store.bumpCoreRevisions([input.thread.id]);
        const resumed = yield* compiler.prepare({
          ...input,
          logicalTime: "2026-12-02T12:00:00.000Z",
          coreRevisions: yield* compiler.readRevisions(input.thread.id),
          approved: capture,
        });
        assert.isUndefined(resumed.approval);
        assert.deepEqual(resumed.write.plan.state, { count: 1 });
        assert.equal(resumed.write.commandId, input.command.commandId);
        assert.equal(resumed.write.logicalTime, input.logicalTime);
        assert.deepEqual(resumed.write.eventIds, prepared.write.eventIds);
        assert.deepEqual(resumed.write.coreRevisions, [
          { threadId: input.thread.id, revision: 1 },
          { threadId: capture.targets[0]!.threadId, revision: 0 },
        ]);
        assert.lengthOf(resumed.events, 1);
        const event = resumed.events[0];
        assert.equal(event?.type, "turn-item.updated");
        if (event?.type === "turn-item.updated" && event.payload.type === "system_notice")
          assert.equal(event.payload.message, "Review approved.");
        else assert.fail("Expected a review notice");
        assert.lengthOf(resumed.effects, 1);
        const effect = resumed.effects[0]!;
        assert.equal(effect.commandId, input.command.commandId);
        if (effect.request.type === "plugin.task") {
          assert.equal(effect.request.task.key, "review-maintenance");
          assert.deepEqual(effect.request.task.payload, { count: 1 });
        } else assert.fail("Expected a review maintenance task");
        assert.equal(decisions(), 1);
        assert.isNull(yield* store.inspect(identity));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "retains replacement across capture, activation and approved replay and refuses older handlers",
    () =>
      Effect.gen(function* () {
        const { input, decisions, scope, activate } = yield* harness("replacement", 21, true);
        const compiler = yield* ThreadPolicyRouting.ThreadPolicyRouting;
        const prepared = yield* compiler.prepare(input);
        const approved = prepared.approval!.capture;
        assert.isTrue(prepared.replacement);
        assert.isTrue(approved.replacement);
        yield* Scope.close(scope, Exit.void);
        const older = yield* activate("older", domain, 20);
        const failure = yield* compiler
          .prepare({ ...input, pin: older.pin, approved })
          .pipe(Effect.flip);
        assert.equal(failure.reason, "incompatible");
        yield* Scope.close(older.scope, Exit.void);
        const current = yield* activate("current", domain, 21);
        const resumed = yield* compiler.prepare({ ...input, pin: current.pin, approved });
        assert.isTrue(resumed.replacement);
        assert.isUndefined(resumed.approval);
        assert.equal(resumed.write.fingerprint, prepared.write.fingerprint);
        assert.equal(decisions(), 1);
      }).pipe(Effect.scoped),
  );

  it.effect("retains a legacy capture without adding authorship or rerunning its callback", () =>
    Effect.gen(function* () {
      const { input, decisions, scope, activate } = yield* harness("legacy-source", 13);
      const { source: _source, ...legacy } = input;
      const compiler = yield* ThreadPolicyRouting.ThreadPolicyRouting;
      const prepared = yield* compiler.prepare(legacy);
      const approved = prepared.approval!.capture;
      assert.isUndefined(approved.request.source);
      assert.isFalse(Object.hasOwn(approved, "replacement"));
      yield* Scope.close(scope, Exit.void);
      const modern = yield* activate("source-aware-generation", domain, 21);
      const resumed = yield* compiler.prepare({ ...input, pin: modern.pin, approved });
      assert.isFalse(Object.hasOwn(resumed, "replacement"));
      assert.equal(resumed.write.fingerprint, prepared.write.fingerprint);
      assert.deepEqual(resumed.write.plan, approved.plan);
      assert.equal(decisions(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "domain",
    "binding",
    "target",
    "parent",
    "command",
    "source",
    "handler",
  ] as const)("refuses changed %s evidence without rerunning the policy", (changed) =>
    Effect.gen(function* () {
      const { input, target, decisions } = yield* harness(`changed-${changed}`);
      const compiler = yield* ThreadPolicyRouting.ThreadPolicyRouting;
      const store = yield* DomainStore.DomainStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const prepared = yield* compiler.prepare(input);
      const approved = prepared.approval!.capture;
      if (changed === "domain")
        yield* sql.withTransaction(
          store.persist(
            {
              ...prepared.write,
              commandId: `${input.command.commandId}:external-change`,
              fingerprint: "external-change",
              plan: { ...prepared.write.plan, state: { count: 2 } },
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
          ...(changed === "command"
            ? { command: { ...input.command, text: "A different proposal." } }
            : {}),
          ...(changed === "source"
            ? { source: { createdBy: "agent", creationSource: "server" } as const }
            : {}),
          ...(changed === "handler"
            ? {
                pin: {
                  ...input.pin,
                  routing: {
                    ...input.pin.routing!,
                    declaration: { ...input.pin.routing!.declaration, localId: "replacement" },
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
    "requires compatible live code and preserves the proposal across activation replacement",
    () =>
      Effect.gen(function* () {
        const { input, scope, activate, decisions } = yield* harness("restored-code");
        const compiler = yield* ThreadPolicyRouting.ThreadPolicyRouting;
        const prepared = yield* compiler.prepare(input);
        const approved = prepared.approval!.capture;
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
        assert.isTrue(resumed.isCurrent());
        assert.equal(resumed.write.logicalTime, approved.request.logicalTime);
        assert.equal(decisions(), 1);
      }).pipe(Effect.scoped),
  );
});

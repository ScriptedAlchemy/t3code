import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadPolicyRefusal,
  type OrchestrationV2DomainEvent,
  type ThreadPolicyBinding,
  type ThreadPolicyRebindRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const stores = Layer.mergeAll(
  ProjectionStore.layer,
  EventStore.layer,
  CommandReceiptStore.layer,
).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provideMerge(SqlitePersistence.layerMemory));
const layer = EventSink.layer.pipe(Layer.provideMerge(stores));
const environmentId = EnvironmentId.make("policy-commands-environment");
const selected: ThreadPolicyBinding = {
  kind: { pluginId: "fixture.policy", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { first: 1, nested: { second: "two", third: true } },
  revision: 2,
};

const setup = Effect.fn("ThreadPolicyCommands.setup")(function* (id: string) {
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(id);
  const projectId = ProjectId.make(`${id}:project`);
  const now = yield* DateTime.now;
  const commandId = CommandId.make(`${id}:project`);
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make(`${id}:project`),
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
        title: "Policy commands",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
  const providerInstanceId = ProviderInstanceId.make("codex");
  const event: OrchestrationV2DomainEvent = {
    id: EventId.make(`${id}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      id: threadId,
      projectId,
      title: "Policy commands",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "default" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    },
  };
  yield* sink.commitCommand({
    commandId: CommandId.make(`${id}:create`),
    threadId,
    commandType: "thread.create",
    acceptedAt: now,
    events: [event],
    effects: [],
  });
  const request: ThreadPolicyRebindRequest = {
    scope: { environmentId, projectId, threadId },
    commandId: CommandId.make(`${id}:rebind`),
    expectedBindingRevision: 1,
    selection: selected,
  };
  return { sink, now, request };
});

const commit = (
  request: ThreadPolicyRebindRequest,
  now: DateTime.Utc,
  previousBinding = BUILTIN_CHAT_POLICY_BINDING,
) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.commitCommand({
      commandId: request.commandId,
      threadId: request.scope.threadId,
      commandType: "thread.policy.rebind",
      acceptedAt: now,
      policyRequest: request,
      effects: [],
      events: [
        {
          id: EventId.make(`${request.commandId}:bound`),
          type: "thread.policy-bound",
          threadId: request.scope.threadId,
          occurredAt: now,
          payload: {
            previousBinding,
            binding: { ...request.selection, revision: request.expectedBindingRevision + 1 },
          },
        },
      ],
    }),
  );

it.layer(layer)("durable scoped policy commands", (it) => {
  it.effect("recovers the exact original binding after later rebinding and event compaction", () =>
    Effect.gen(function* () {
      const { request, now } = yield* setup("policy-exact");
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* receipts.recoverPolicyCommand(request), {
        status: "missing",
        commandId: request.commandId,
      });
      const result = yield* commit(request, now);
      const next = {
        ...request,
        commandId: CommandId.make("policy-exact:next"),
        expectedBindingRevision: 2,
        selection: { ...selected, config: { label: "Later selection" } },
      };
      yield* commit(next, now, selected);
      yield* sql`DELETE FROM orchestration_events WHERE command_id = ${request.commandId}`;
      const recovered = yield* receipts.recoverPolicyCommand(request);
      assert.deepEqual(recovered, {
        status: "committed",
        commandId: request.commandId,
        binding: selected,
        sequence: result.receipt.resultSequence,
      });
      assert.deepEqual(
        yield* receipts.recoverPolicyCommand({
          ...request,
          selection: { ...selected, config: { nested: { third: true, second: "two" }, first: 1 } },
        }),
        recovered,
      );
      assert.strictEqual(
        (yield* projection.getThreadPolicyHistory(request.scope.threadId)).binding.revision,
        3,
      );
      for (const changed of [
        { ...request, expectedBindingRevision: 2 },
        { ...request, selection: { ...selected, config: { first: 2 } } },
        { ...request, scope: { ...request.scope, environmentId: EnvironmentId.make("other") } },
        { ...request, commandId: CommandId.make("policy-exact:create") },
      ])
        assert.strictEqual(
          (yield* receipts.recoverPolicyCommand(changed).pipe(Effect.flip)).code,
          "command-conflict",
        );
    }),
  );

  it.effect(
    "rolls back binding, history and core receipt if durable request persistence fails",
    () =>
      Effect.gen(function* () {
        const { request, now } = yield* setup("policy-rollback");
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TRIGGER fail_policy_command BEFORE INSERT ON orchestration_v2_thread_policy_commands
        BEGIN SELECT RAISE(FAIL, 'policy receipt persistence failed'); END`;
        yield* commit(request, now).pipe(Effect.flip);
        yield* sql`DROP TRIGGER fail_policy_command`;
        assert.deepEqual(yield* receipts.recoverPolicyCommand(request), {
          status: "missing",
          commandId: request.commandId,
        });
        const stored = yield* projection.getThreadPolicyHistory(request.scope.threadId);
        assert.deepEqual(stored.binding, BUILTIN_CHAT_POLICY_BINDING);
        assert.deepEqual(
          stored.history.entries.map((entry) => entry.binding.revision),
          [1],
        );
        assert.strictEqual(
          (yield* sql`SELECT 1 FROM orchestration_events WHERE command_id = ${request.commandId}`)
            .length,
          0,
        );
        yield* commit(request, now);
        assert.strictEqual((yield* receipts.recoverPolicyCommand(request)).status, "committed");
      }),
  );

  it.effect("persists exact refusals and checks current scope before exposing them", () =>
    Effect.gen(function* () {
      const { sink, request, now } = yield* setup("policy-refused");
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const refusal = new ThreadPolicyRefusal({ threadId: request.scope.threadId, reason: "busy" });
      yield* sink.commitRejectedCommand({
        commandId: request.commandId,
        threadId: request.scope.threadId,
        commandType: "thread.policy.rebind",
        rejectedAt: now,
        error: refusal.message,
        policyRequest: request,
        policyRefusal: refusal,
      });
      const recovered = yield* receipts.recoverPolicyCommand(request);
      assert.strictEqual(recovered.status, "rejected");
      if (recovered.status === "rejected") assert.strictEqual(recovered.refusal?.reason, "busy");
      assert.strictEqual(
        (yield* receipts
          .recoverPolicyCommand({ ...request, expectedBindingRevision: 2 })
          .pipe(Effect.flip)).code,
        "command-conflict",
      );
      yield* sql`UPDATE projection_projects SET deleted_at = '2026-12-01T00:00:00.000Z' WHERE project_id = ${request.scope.projectId}`;
      assert.strictEqual(
        (yield* receipts.recoverPolicyCommand(request).pipe(Effect.flip)).code,
        "invalid-scope",
      );
    }),
  );
});

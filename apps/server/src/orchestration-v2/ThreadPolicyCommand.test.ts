import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ThreadPolicyRebindRequest,
} from "@t3tools/contracts/threadPolicy";
import {
  threadPolicyControlsRelease,
  reviewSelection,
} from "@t3tools/plugin-thread-context/thread-policy-controls";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  create,
  createProject,
  identity,
  layerRuntime,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";

const read = [AuthOrchestrationReadScope];
const operate = [AuthOrchestrationOperateScope];

it.effect(
  "commits the exact rebind receipt atomically and recovers it after compaction and plugin loss",
  () =>
    Effect.gen(function* () {
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const database = (yield* Path.Path).join(root, "state.sqlite");
      const runtime = () => layerRuntime("policy-receipts", undefined, undefined, database);
      const {
        initialMessage: _message,
        policySelection: _selection,
        ...thread
      } = create("receipt");
      const { scope } = identity(thread.threadId);
      const request: ThreadPolicyRebindRequest = {
        scope,
        commandId: CommandId.make("receipt:change"),
        expectedBindingRevision: 1,
        selection: reviewSelection,
      };
      const stale = { ...request, commandId: CommandId.make("receipt:stale") };
      const committed = yield* Effect.gen(function* () {
        const service = yield* Orchestrator.OrchestratorV2;
        const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
        const release = threadPolicyControlsRelease("file:///unused/mf-manifest.json");
        yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
        yield* registry.register({
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation: "first",
          implementation: {
            declaration: release.threadKinds[0],
            config: Schema.Struct({
              label: Schema.String,
              filters: Schema.Struct({ includeDrafts: Schema.Boolean, limit: Schema.Number }),
            }),
          },
          isCurrent: () => true,
        });
        yield* registry.finish;
        yield* createProject(root);
        yield* service.dispatch(thread);
        const sql = yield* SqlClient.SqlClient;
        const before = yield* service.getScopedThreadPolicy({ scope }, read);
        const sequence = yield* service.getThreadEventSequence(scope.threadId);
        yield* sql`CREATE TRIGGER fail_policy_receipt BEFORE INSERT ON orchestration_v2_thread_policy_commands
        BEGIN SELECT RAISE(ABORT, 'simulated receipt write failure'); END`;
        assert.equal(
          (yield* Effect.flip(service.rebindThreadPolicy(request, operate))).code,
          "internal",
        );
        assert.deepEqual(yield* service.getScopedThreadPolicy({ scope }, read), before);
        assert.equal(yield* service.getThreadEventSequence(scope.threadId), sequence);
        assert.isEmpty(
          yield* sql`SELECT 1 FROM orchestration_events WHERE command_id = ${request.commandId}`,
        );
        assert.isEmpty(
          yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${request.commandId}`,
        );
        assert.deepEqual(yield* service.recoverThreadPolicy(request, operate), {
          status: "missing",
          commandId: request.commandId,
        });
        yield* sql`DROP TRIGGER fail_policy_receipt`;
        const result = yield* service.rebindThreadPolicy(request, operate);
        assert.deepEqual(result.binding, { ...reviewSelection, revision: 2 });
        const refused = yield* Effect.flip(service.rebindThreadPolicy(stale, operate));
        assert.equal(refused.refusal?.reason, "stale-binding");
        const next = yield* service.rebindThreadPolicy(
          {
            ...request,
            commandId: CommandId.make("receipt:later"),
            expectedBindingRevision: 2,
            selection: {
              ...reviewSelection,
              config: { ...reviewSelection.config, label: "Later" },
            },
          },
          operate,
        );
        assert.equal(next.binding.revision, 3);
        const deleted =
          yield* sql`DELETE FROM orchestration_events WHERE command_id = ${request.commandId} RETURNING sequence`;
        assert.isNotEmpty(deleted);
        return result;
      }).pipe(Effect.provide(runtime()), Effect.scoped);

      yield* Effect.gen(function* () {
        const service = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        yield* (yield* ThreadPolicyRegistry.ThreadPolicyRegistry).finish;
        const current = yield* service.getScopedThreadPolicy({ scope }, read);
        assert.isFalse(current.availability.available);
        assert.deepEqual(
          current.history.entries.map((entry) => entry.binding.revision),
          [3, 2, 1],
        );
        const sequence = yield* service.getThreadEventSequence(scope.threadId);
        const changes = yield* sql`SELECT total_changes() AS count`;
        const { replayed: _replayed, ...receipt } = committed;
        assert.deepEqual(yield* service.recoverThreadPolicy(request, operate), receipt);
        assert.deepEqual(
          yield* service.recoverThreadPolicy(
            {
              ...request,
              selection: {
                ...reviewSelection,
                config: {
                  filters: { limit: 3, includeDrafts: false },
                  label: reviewSelection.config.label,
                },
              },
            },
            operate,
          ),
          receipt,
        );
        const rejection = yield* service.recoverThreadPolicy(stale, operate);
        assert.equal(rejection.status, "rejected");
        if (rejection.status === "rejected")
          assert.equal(rejection.refusal?.reason, "stale-binding");
        assert.equal(
          (yield* Effect.flip(service.recoverThreadPolicy(request, read))).code,
          "forbidden",
        );
        for (const outside of [
          { ...scope, environmentId: EnvironmentId.make("other") },
          { ...scope, projectId: ProjectId.make("other") },
          { ...scope, threadId: ThreadId.make("other") },
        ]) {
          assert.equal(
            (yield* Effect.flip(
              service.recoverThreadPolicy({ ...request, scope: outside }, operate),
            )).code,
            "invalid-scope",
          );
        }
        assert.deepEqual(yield* sql`SELECT total_changes() AS count`, changes);
        for (const different of [
          { ...request, selection: BUILTIN_CHAT_POLICY_BINDING },
          { ...request, expectedBindingRevision: 2 },
          {
            ...request,
            selection: {
              ...reviewSelection,
              config: {
                ...reviewSelection.config,
                filters: { ...reviewSelection.config.filters, includeDrafts: true },
              },
            },
          },
          { ...request, commandId: thread.commandId },
        ]) {
          assert.equal(
            (yield* Effect.flip(service.recoverThreadPolicy(different, operate))).code,
            "command-conflict",
          );
          assert.equal(
            (yield* Effect.flip(service.rebindThreadPolicy(different, operate))).code,
            "command-conflict",
          );
        }
        assert.deepEqual(yield* service.rebindThreadPolicy(request, operate), {
          ...committed,
          replayed: true,
        });
        assert.equal(
          (yield* Effect.flip(service.rebindThreadPolicy(stale, operate))).refusal?.reason,
          "stale-binding",
        );
        assert.deepEqual(yield* service.getScopedThreadPolicy({ scope }, read), current);
        assert.equal(yield* service.getThreadEventSequence(scope.threadId), sequence);
        yield* service.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("receipt:delete"),
          threadId: scope.threadId,
        });
        assert.equal(
          (yield* Effect.flip(service.recoverThreadPolicy(request, operate))).code,
          "invalid-scope",
        );
      }).pipe(Effect.provide(runtime()), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "leaves unauthorized requests missing and records a terminal busy refusal for the exact ID",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const { initialMessage: _message, policySelection: _selection, ...thread } = create("busy");
      const { scope } = identity(thread.threadId);
      const { kind, configVersion, config } = BUILTIN_CHAT_POLICY_BINDING;
      const request = {
        scope,
        commandId: CommandId.make("busy:reset"),
        expectedBindingRevision: 1,
        selection: { kind, configVersion, config },
      };
      yield* (yield* ThreadPolicyRegistry.ThreadPolicyRegistry).finish;
      yield* createProject();
      yield* service.dispatch(thread);
      assert.equal(
        (yield* Effect.flip(service.rebindThreadPolicy(request, read))).code,
        "forbidden",
      );
      const elsewhere = { ...scope, projectId: ProjectId.make("another") };
      assert.equal(
        (yield* Effect.flip(service.rebindThreadPolicy({ ...request, scope: elsewhere }, operate)))
          .code,
        "invalid-scope",
      );
      const raw = (commandId: CommandId) =>
        service.dispatch({
          type: "thread.policy.rebind",
          commandId,
          threadId: thread.threadId,
          selection: request.selection,
          expectedBindingRevision: request.expectedBindingRevision,
        });
      assert.equal((yield* Effect.flip(raw(request.commandId)))._tag, "ThreadPolicyOperationError");
      assert.equal((yield* service.recoverThreadPolicy(request, operate)).status, "missing");
      yield* service.dispatch({
        ...send(thread.threadId, "busy:send", "Wait for review"),
        dispatchMode: { type: "defer_start" },
      });
      const refused = yield* Effect.flip(service.rebindThreadPolicy(request, operate));
      assert.equal(refused.refusal?.reason, "busy");
      assert.deepEqual(yield* service.recoverThreadPolicy(request, operate), {
        commandId: request.commandId,
        status: "rejected",
        refusal: refused.refusal,
      });
      assert.equal((yield* Effect.flip(raw(request.commandId)))._tag, "ThreadPolicyOperationError");
      assert.equal(
        (yield* Effect.flip(service.rebindThreadPolicy(request, operate))).refusal?.reason,
        "busy",
      );
      assert.equal(
        (yield* Effect.flip(
          service.rebindThreadPolicy({ ...request, expectedBindingRevision: 2 }, operate),
        )).code,
        "command-conflict",
      );
      assert.equal((yield* service.getScopedThreadPolicy({ scope }, read)).binding.revision, 1);
    }).pipe(Effect.provide(layerRuntime("busy-receipt")), Effect.scoped),
);

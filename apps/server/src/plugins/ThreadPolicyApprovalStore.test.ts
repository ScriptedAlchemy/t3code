import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ThreadPolicyApprovalRespondRequest,
  type ThreadPolicyApprovalRespondResult,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as Store from "./ThreadPolicyApprovalStore.ts";

const scope = {
  environmentId: EnvironmentId.make("approval-environment"),
  projectId: ProjectId.make("approval-project"),
  threadId: ThreadId.make("approval-thread"),
};
const requestedAt = "2026-12-01T10:00:00.000Z";
const expiresAt = "2026-12-02T10:00:00.000Z";
const resolvedAt = "2026-12-01T11:00:00.000Z";
const principal = "client:approval-store";

function proposal(suffix = "first"): Store.StoredApproval {
  return {
    id: `proposal:${suffix}`,
    scope,
    sourceCommandId: CommandId.make(`source:${suffix}`),
    digest: `digest:${suffix}`,
    binding: {
      kind: { pluginId: "fixture/approvals", localId: "review", contractVersion: "1" },
      configVersion: 1,
      config: {},
      revision: 1,
    },
    summary: "Create the requested review task.",
    requestedAt,
    expiresAt,
    status: "pending",
    payload: {
      command: { privateText: "Never include this in a public approval." },
      allocatedIds: ["stable-child-id"],
    },
    requestingPrincipal: "requester:store-fixture",
  };
}

function response(
  decision: ThreadPolicyApprovalRespondRequest["decision"] = "approve",
  record = proposal(),
): ThreadPolicyApprovalRespondRequest {
  return {
    scope: record.scope,
    proposalId: record.id,
    commandId: CommandId.make(`response:${decision}:${record.id}`),
    digest: record.digest,
    decision,
  };
}

function testLayer(filename = ":memory:") {
  const database = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(
      NodeSqliteClient.layer({ filename, readerWorker: false, writerWorker: false }),
    ),
  );
  return Store.layer.pipe(Layer.provideMerge(database));
}

describe("thread policy approval persistence", () => {
  it.effect("keeps exact request identity private and refuses conflicting source replays", () =>
    Effect.gen(function* () {
      const store = yield* Store.ThreadPolicyApprovalStore;
      const record = proposal();
      expect(yield* store.insert(record)).toBe(true);
      expect(
        yield* store.insert({
          ...record,
          payload: {
            allocatedIds: ["stable-child-id"],
            command: { privateText: "Never include this in a public approval." },
          },
        }),
      ).toBe(false);
      expect(yield* store.get(record.id, scope)).toEqual(record);
      expect(yield* store.getBySourceCommandId(record.sourceCommandId)).toEqual(record);
      expect(yield* store.getBySourceCommandId(CommandId.make("missing-source"))).toBeNull();
      expect(
        yield* store.insert({ ...record, payload: { command: "changed" } }).pipe(Effect.flip),
      ).toMatchObject({ reason: "conflict" });
      expect(
        yield* store.insert({ ...record, id: "another-proposal" }).pipe(Effect.flip),
      ).toMatchObject({ reason: "conflict" });
      const elsewhere = { ...scope, environmentId: EnvironmentId.make("another-environment") };
      expect(yield* store.get(record.id, elsewhere)).toBeNull();
      expect(yield* store.list({ scope: elsewhere })).toEqual([]);
      const listed = yield* store.list({ scope });
      expect(listed).toEqual([
        {
          id: "proposal:first",
          scope,
          sourceCommandId: "source:first",
          digest: "digest:first",
          binding: {
            kind: { pluginId: "fixture/approvals", localId: "review", contractVersion: "1" },
            configVersion: 1,
            config: {},
            revision: 1,
          },
          summary: "Create the requested review task.",
          requestedAt,
          expiresAt,
          status: "pending",
        },
      ]);
      expect(
        yield* store
          .insert({ ...proposal("invalid-time"), expiresAt: "tomorrow" })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "invalid-input" });
      expect(yield* store.list({ scope })).toHaveLength(1);
      yield* store.insert({ ...record, id: "another-scoped-proposal", scope: elsewhere });
      expect(
        yield* store.getBySourceCommandId(record.sourceCommandId).pipe(Effect.flip),
      ).toMatchObject({
        reason: "conflict",
      });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("joins the host transaction and permits exactly one competing terminal decision", () =>
    Effect.gen(function* () {
      const store = yield* Store.ThreadPolicyApprovalStore;
      const sql = yield* SqlClient.SqlClient;
      const record = proposal();
      yield* sql`CREATE TABLE approval_test_work (proposal_id TEXT PRIMARY KEY)`;
      yield* sql
        .withTransaction(
          store.insert(record).pipe(Effect.andThen(Effect.fail("rollback-proposal"))),
        )
        .pipe(Effect.flip);
      expect(yield* store.get(record.id, scope)).toBeNull();
      yield* store.insert(record);
      const approve = response();
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const approval = yield* store.finalize({
              proposalId: record.id,
              scope,
              digest: record.digest,
              status: "approved",
              resolvedAt,
              resultSequence: 7,
            });
            expect(approval).not.toBeNull();
            yield* sql`INSERT INTO approval_test_work VALUES (${record.id})`;
            yield* store.recordResponse(approve, principal, {
              commandId: approve.commandId,
              sequence: 7,
              approval: approval!,
            });
            return yield* Effect.fail("rollback-approved-work");
          }),
        )
        .pipe(Effect.flip);
      expect((yield* store.get(record.id, scope))?.status).toBe("pending");
      expect(yield* store.recoverResponse(approve, principal)).toBeNull();
      expect(yield* sql`SELECT * FROM approval_test_work`).toEqual([]);
      const outcomes = yield* Effect.forEach(
        ["approved", "declined"] as const,
        (status) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const approval = yield* store.finalize({
                proposalId: record.id,
                scope,
                digest: record.digest,
                status,
                resolvedAt,
                resultSequence: status === "approved" ? 7 : 9,
              });
              if (approval === null) return null;
              if (status === "approved")
                yield* sql`INSERT INTO approval_test_work VALUES (${record.id})`;
              const request = response(status === "approved" ? "approve" : "decline");
              const result: ThreadPolicyApprovalRespondResult = {
                commandId: request.commandId,
                sequence: status === "approved" ? 7 : 9,
                approval,
              };
              yield* store.recordResponse(request, principal, result);
              return { request, result };
            }),
          ),
        { concurrency: "unbounded" },
      );
      const successes = outcomes.flatMap((outcome) => (outcome === null ? [] : [outcome]));
      expect(successes).toHaveLength(1);
      const winner = successes[0]!;
      expect(yield* store.recoverResponse(winner.request, principal)).toEqual(winner.result);
      expect(yield* store.recordResponse(winner.request, principal, winner.result)).toBe(false);
      expect(
        yield* store
          .recordResponse({ ...winner.request, digest: "changed-digest" }, principal, winner.result)
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "conflict" });
      expect(
        yield* store
          .recordResponse(winner.request, principal, {
            ...winner.result,
            sequence: winner.result.sequence + 1,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "conflict" });
      expect(yield* store.insert(record)).toBe(false);
      const expectedStatus = winner.request.decision === "approve" ? "approved" : "declined";
      expect(winner.result.approval.status).toBe(expectedStatus);
      expect((yield* store.get(record.id, scope))?.status).toBe(expectedStatus);
      expect((yield* store.getBySourceCommandId(record.sourceCommandId))?.status).toBe(
        expectedStatus,
      );
      expect(
        yield* store
          .recoverResponse(
            {
              ...winner.request,
              decision: winner.request.decision === "approve" ? "decline" : "approve",
            },
            principal,
          )
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "conflict" });
      expect(
        yield* store.recoverResponse(winner.request, "different-principal").pipe(Effect.flip),
      ).toMatchObject({ reason: "conflict" });
      expect(yield* sql`SELECT * FROM approval_test_work`).toHaveLength(
        expectedStatus === "approved" ? 1 : 0,
      );
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "refuses an expired approval at final CAS and finalizes expiry or Stop without plugin code",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ThreadPolicyApprovalStore;
        const sql = yield* SqlClient.SqlClient;
        const expired = proposal("expires");
        const pending = { ...proposal("waiting"), expiresAt: "2026-12-03T10:00:00.000Z" };
        const unrelated = {
          ...proposal("unrelated"),
          scope: { ...scope, threadId: ThreadId.make("unrelated-thread") },
        };
        yield* store.insert(expired);
        yield* store.insert(pending);
        yield* store.insert(unrelated);
        expect(
          yield* store.finalize({
            proposalId: expired.id,
            scope,
            digest: expired.digest,
            status: "approved",
            resolvedAt: expiresAt,
            resultSequence: 7,
          }),
        ).toBeNull();
        expect(
          yield* store.finalize({
            proposalId: pending.id,
            scope,
            digest: "wrong-digest",
            status: "approved",
            resolvedAt,
            resultSequence: 7,
          }),
        ).toBeNull();
        expect(yield* store.expire(scope, expiresAt)).toMatchObject([
          { id: expired.id, status: "expired", resolvedAt: expiresAt },
        ]);
        expect(yield* store.expire(scope, expiresAt)).toEqual([]);
        yield* sql
          .withTransaction(
            store
              .cancelThread(scope.threadId, expiresAt, 12)
              .pipe(Effect.andThen(Effect.fail("rollback-stop"))),
          )
          .pipe(Effect.flip);
        expect((yield* store.get(pending.id, scope))?.status).toBe("pending");
        expect(yield* store.cancelThread(scope.threadId, expiresAt, 12)).toMatchObject([
          { id: pending.id, status: "cancelled", resultSequence: 12 },
        ]);
        expect(yield* store.cancelThread(scope.threadId, expiresAt, 13)).toEqual([]);
        expect((yield* store.get(expired.id, scope))?.status).toBe("expired");
        expect((yield* store.get(pending.id, scope))?.resultSequence).toBe(12);
        expect(
          yield* store.finalize({
            proposalId: pending.id,
            scope,
            digest: pending.digest,
            status: "approved",
            resolvedAt: expiresAt,
            resultSequence: 14,
          }),
        ).toBeNull();
        expect((yield* store.get(unrelated.id, unrelated.scope))?.status).toBe("pending");
        expect(yield* store.list({ scope, limit: 1 })).toHaveLength(1);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "retains terminal receipts across SQLite reopen and erases proposal content with its thread",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-policy-approval-store-",
        });
        const filename = path.join(directory, "state.sqlite");
        const record = proposal();
        const request = response("decline");
        const unrelated = {
          ...proposal("retained"),
          scope: { ...scope, threadId: ThreadId.make("retained-thread") },
        };
        const unrelatedRequest = response("decline", unrelated);
        yield* Effect.gen(function* () {
          const store = yield* Store.ThreadPolicyApprovalStore;
          yield* store.insert(record);
          yield* store.insert(unrelated);
        }).pipe(Effect.provide(testLayer(filename)));
        const result = yield* Effect.gen(function* () {
          const store = yield* Store.ThreadPolicyApprovalStore;
          const sql = yield* SqlClient.SqlClient;
          expect(yield* store.get(record.id, scope)).toEqual(record);
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              const approval = yield* store.finalize({
                proposalId: record.id,
                scope,
                digest: record.digest,
                status: "declined",
                resolvedAt,
                resultSequence: 3,
              });
              expect(approval).not.toBeNull();
              const result = { commandId: request.commandId, sequence: 3, approval: approval! };
              yield* store.recordResponse(request, principal, result);
              return result;
            }),
          );
        }).pipe(Effect.provide(testLayer(filename)));
        yield* Effect.gen(function* () {
          const store = yield* Store.ThreadPolicyApprovalStore;
          const sql = yield* SqlClient.SqlClient;
          expect(yield* store.recoverResponse(request, principal)).toEqual(result);
          expect((yield* store.get(record.id, scope))?.payload).toEqual(record.payload);
          const unrelatedApproval = yield* store.finalize({
            proposalId: unrelated.id,
            scope: unrelated.scope,
            digest: unrelated.digest,
            status: "declined",
            resolvedAt,
            resultSequence: 4,
          });
          const unrelatedResult = {
            commandId: unrelatedRequest.commandId,
            sequence: 4,
            approval: unrelatedApproval!,
          };
          yield* store.recordResponse(unrelatedRequest, principal, unrelatedResult);
          yield* sql
            .withTransaction(
              store
                .purgeThread(scope.threadId)
                .pipe(Effect.andThen(Effect.fail("rollback-delete"))),
            )
            .pipe(Effect.flip);
          expect((yield* store.get(record.id, scope))?.payload).toEqual(record.payload);
          expect(yield* store.recoverResponse(request, principal)).toEqual(result);
          yield* sql.withTransaction(store.purgeThread(scope.threadId));
          expect(yield* store.get(record.id, scope)).toBeNull();
          expect(yield* store.recoverResponse(request, principal)).toBeNull();
          expect(yield* store.list({ scope })).toEqual([]);
          expect(yield* store.get(unrelated.id, unrelated.scope)).toMatchObject({
            id: unrelated.id,
            status: "declined",
          });
          expect(yield* store.recoverResponse(unrelatedRequest, principal)).toEqual(
            unrelatedResult,
          );
          expect(yield* sql`SELECT thread_id FROM plugin_thread_policy_approvals`).toEqual([
            { thread_id: unrelated.scope.threadId },
          ]);
          expect(yield* sql`SELECT thread_id FROM plugin_thread_policy_approval_receipts`).toEqual([
            { thread_id: unrelated.scope.threadId },
          ]);
        }).pipe(Effect.provide(testLayer(filename)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

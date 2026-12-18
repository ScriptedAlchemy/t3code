import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  MessageId,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2TurnItemJson,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import type { FeatureContextDeclaration } from "@t3tools/plugin-api/feature-context";
import {
  FeatureEvidence,
  type FeatureEvidenceRecord,
  type FeatureProjectEvidence,
} from "@t3tools/plugin-api/feature-evidence";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as LegacyProjectReads from "../project/LegacyProjectReads.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ContextCoordinator from "./ContextCoordinator.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";

const scope = {
  environmentId: EnvironmentId.make("evidence-environment"),
  projectId: ProjectId.make("evidence-project"),
  threadId: ThreadId.make("evidence-thread"),
};
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const runId = RunId.make("evidence-run");
const providerInstanceId = ProviderInstanceId.make("evidence-provider");
const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeThread = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const decodeTurnItem = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const thread = (id = scope.threadId): OrchestrationV2AppThread => ({
  id,
  projectId: scope.projectId,
  title: "Evidence thread",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "fixture" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  linkedPullRequest: {
    projectId: scope.projectId,
    repository: "example/repo",
    number: 7,
    url: "https://github.com/example/repo/pull/7",
  },
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
});
const message = (
  id: string,
  text: string,
  threadId = scope.threadId,
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  createdBy: "agent",
  creationSource: "provider",
  threadId,
  runId,
  nodeId: null,
  role: "assistant",
  text,
  attachments: [],
  streaming: false,
  createdAt: now,
  updatedAt: now,
});
const event = (id: string, input: Pick<OrchestrationV2DomainEvent, "type" | "payload">) => ({
  id: EventId.make(id),
  threadId: scope.threadId,
  occurredAt: now,
  ...input,
});

const stores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
);
const hostLayer = Layer.merge(FeatureEvidenceHost.layer, ContextDeliveryStore.layer).pipe(
  Layer.provideMerge(stores),
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(scope.environmentId),
    }),
  ),
);
const layer = hostLayer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const commit = Effect.fn("EvidenceTest.commit")(function* (
  changes: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const stored = yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* events.appendAgentEvents({ events: changes });
      for (const change of changes) yield* projections.apply(change);
      return stored;
    }),
  );
  yield* events.publishCommitted(stored);
});

const createProject = Effect.fn("EvidenceTest.createProject")(function* (
  projectId: ProjectId,
  workspaceRoot = "/workspace/project",
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const project = yield* events.appendProjectEvent({
    eventId: EventId.make(`created:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    occurredAt: DateTime.formatIso(now),
    type: "project.created",
    payload: {
      projectId,
      title: "Evidence project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    },
  });
  yield* projects.apply(project);
});

const seed = Effect.gen(function* () {
  yield* createProject(scope.projectId);
  yield* commit([
    {
      ...event("thread-created", { type: "thread.created", payload: thread() }),
      type: "thread.created",
      payload: thread(),
    },
  ]);
});

describe("scope-bound canonical feature evidence", () => {
  it.effect("resolves an admitted Git checkout without admitting unrelated worktree roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcs = yield* VcsProcess.VcsProcess;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "checkout-evidence-" });
      const main = path.join(temp, "main");
      const alias = path.join(temp, "alias");
      const linked = path.join(temp, "linked");
      const foreign = path.join(temp, "foreign");
      const git = (cwd: string, ...args: string[]) =>
        vcs.run({
          operation: "CheckoutEvidenceTest.git",
          command: "git",
          cwd,
          args: ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
        });
      yield* fs.makeDirectory(main);
      yield* fs.makeDirectory(foreign);
      yield* git(main, "init", "-q", "--template=");
      yield* git(main, "commit", "-qm", "Initial", "--allow-empty");
      yield* git(main, "worktree", "add", "-q", "--detach", linked, "HEAD");
      yield* git(foreign, "init", "-q", "--template=");
      yield* fs.symlink(main, alias);
      yield* createProject(scope.projectId, alias);
      const foreignProject = ProjectId.make("foreign-project");
      yield* createProject(foreignProject, foreign);
      const nested = path.join(linked, "nested");
      yield* fs.makeDirectory(nested);
      const selectors = [null, main, linked, foreign, nested, path.join(temp, "missing")];
      const threads = selectors.map((worktreePath, index) => ({
        ...thread(ThreadId.make("checkout:" + index)),
        worktreePath,
      }));
      yield* commit(
        threads.map((payload) => ({
          id: EventId.make("created:" + payload.id),
          threadId: payload.id,
          occurredAt: now,
          type: "thread.created" as const,
          payload,
        })),
      );
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = (threadId: ThreadId, projectId = scope.projectId) =>
        host.bind({ scope: { ...scope, threadId, projectId }, isCurrent: Effect.succeed(true) });
      const readIdentity = Effect.fnUntraced(function* (threadId: ThreadId) {
        const bound = evidence(threadId);
        return yield* bound.readCheckoutIdentity!((yield* bound.readWorkspace).revision);
      });
      const [primary, direct, secondary] = yield* Effect.forEach(threads.slice(0, 3), ({ id }) =>
        readIdentity(id),
      );
      expect(primary?.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(primary).toEqual(direct);
      expect(primary?.digest).not.toBe(secondary?.digest);
      expect(Object.keys(primary!)).toEqual(["digest", "binding"]);
      for (const { id } of threads.slice(3)) {
        expect((yield* readIdentity(id).pipe(Effect.flip)).reason).toBe("unavailable");
      }
      const wrongProject = evidence(threads[0]!.id, foreignProject);
      expect((yield* wrongProject.readCheckoutIdentity!("other").pipe(Effect.flip)).reason).toBe(
        "invalid-scope",
      );
      const primaryEvidence = evidence(threads[0]!.id);
      expect((yield* primaryEvidence.readCheckoutIdentity!("other").pipe(Effect.flip)).reason).toBe(
        "stale",
      );
    }).pipe(
      Effect.provide(
        layer.pipe(Layer.provideMerge(VcsProcess.layer), Layer.provideMerge(NodeServices.layer)),
      ),
      Effect.scoped,
    ),
  );

  it.effect(
    "rechecks the sender and project of a legacy citation and excludes deleted checkpoint owners",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const sent = {
          ...message("cited", "same words"),
          role: "user",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("sender"),
        } as const;
        const update = (payload: OrchestrationV2ConversationMessage) =>
          commit([
            {
              id: EventId.make(`updated:${payload.senderThreadId}`),
              threadId: scope.threadId,
              occurredAt: now,
              type: "message.updated",
              payload,
            },
          ]);
        yield* update(sent);
        const input = { projectId: scope.projectId, threadId: scope.threadId, messageId: sent.id };
        const original = yield* LegacyProjectReads.readSource(input);
        if (original.state !== "available") throw new Error("Missing citation");
        expect(original.provenance?.senderThreadId).toBe(sent.senderThreadId);
        yield* update({ ...sent, senderThreadId: ThreadId.make("other") });
        expect(
          yield* LegacyProjectReads.readSource({ ...input, digest: original.source.digest }),
        ).toEqual({ state: "unavailable", reason: "changed" });
        const other = ProjectId.make("other");
        yield* createProject(other, "/workspace/other");
        expect(yield* LegacyProjectReads.readSource({ ...input, projectId: other })).toEqual({
          state: "unavailable",
          reason: "wrong_project",
        });
        const read = LegacyProjectReads.fileHistory({
          projectId: scope.projectId,
          path: "./file.ts",
        });
        yield* sql`INSERT INTO orchestration_v2_projection_checkpoints
        (checkpoint_id, thread_id, scope_id, node_id, ordinal_within_scope, status, captured_at, payload_json)
        VALUES ('c1', ${scope.threadId}, 'scope', 'node', 1, 'ready', '2026-12-01T00:00:00Z',
          '{"files":[{"path":"file.ts","additions":4}]}'),
          ('c2', ${scope.threadId}, 'scope', 'node', 2, 'ready', '2026-12-02T00:00:00Z',
          '{"files":[{"path":"file.ts","deletions":4,"kind":"deleted"}]}')`;
        expect((yield* read).entries).toMatchObject([
          {
            threadId: scope.threadId,
            checkpoints: 2,
            additions: 4,
            deletions: 4,
            lastKind: "deleted",
          },
        ]);
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${scope.threadId}`;
        expect((yield* read).entries).toEqual([]);
        expect(yield* LegacyProjectReads.readSource(input)).toEqual({
          state: "unavailable",
          reason: "deleted",
        });
      }).pipe(Effect.provide(Layer.merge(layer, NodeCrypto.layerDigest))),
  );

  it.effect("pages revision-bound message provenance without transferring private fields", () =>
    Effect.gen(function* () {
      yield* seed;
      const sender = ThreadId.make("sending-thread");
      const remote = EnvironmentId.make("linked-environment");
      yield* commit([
        {
          id: EventId.make("sender-created"),
          threadId: sender,
          occurredAt: now,
          type: "thread.created",
          payload: { ...thread(sender), title: "private sender title" },
        },
      ]);
      const local = {
        ...message("message:a", "private body 🙂".repeat(2_000)),
        role: "user",
        creationSource: "mcp",
        senderThreadId: sender,
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make("private-attachment"),
            name: "private image.png",
            mimeType: "image/png",
            sizeBytes: 42,
          },
        ],
        context: {
          version: 1,
          guest: {
            guestMessageId: GuestMessageId.make("private-guest"),
            name: "private guest name",
            text: "private guest text",
          },
          records: [],
        },
      } satisfies OrchestrationV2ConversationMessage;
      const linked = {
        ...message("message:b", "private linked body"),
        role: "user",
        creationSource: "mcp",
        linkedSender: {
          environmentId: remote,
          threadId: sender,
          title: "private linked title",
        },
      } satisfies OrchestrationV2ConversationMessage;
      const unattributed = {
        ...message("message:c", `[T3 Code: the agent in T3 thread "${sender}" sent this message]`),
        createdBy: "user",
        creationSource: "web",
        role: "user",
        runId: null,
      } satisfies OrchestrationV2ConversationMessage;
      yield* commit(
        [local, linked, unattributed, message("message:ab", "foreign body", sender)].map(
          (payload) => ({
            id: EventId.make(`updated:${payload.id}`),
            threadId: payload.threadId,
            occurredAt: now,
            type: "message.updated",
            payload,
          }),
        ),
      );
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const isCurrent = Effect.succeed(true);
      const evidence = host.bind({ scope, version: "3", isCurrent });
      const { revision } = yield* evidence.readWorkspace;
      const query = { kind: "message", messageMetadata: true, revision, limit: 1 } as const;
      const first = yield* evidence.query(query);
      const second = yield* evidence.query({ ...query, cursor: first.nextCursor! });
      const third = yield* evidence.query({ ...query, cursor: second.nextCursor! });
      const legacy = yield* evidence.query({ kind: "message", limit: 3 });
      const common = { threadId: scope.threadId, role: "user", createdAt: DateTime.formatIso(now) };
      expect(first).toMatchObject({ revision, completeness: "more" });
      expect(second).toMatchObject({ revision, completeness: "more" });
      expect(third).toMatchObject({ revision, completeness: "complete", nextCursor: null });
      expect([first.items[0], second.items[0], third.items[0]]).toStrictEqual([
        {
          id: "message:a",
          runId,
          characters: expect.any(Number),
          message: { ...common, createdBy: "agent", creationSource: "mcp", senderThreadId: sender },
        },
        {
          id: "message:b",
          runId,
          characters: expect.any(Number),
          message: {
            ...common,
            createdBy: "agent",
            creationSource: "mcp",
            linkedSender: { environmentId: remote, threadId: sender },
          },
        },
        {
          id: "message:c",
          runId: null,
          characters: expect.any(Number),
          message: { ...common, createdBy: "user", creationSource: "web" },
        },
      ]);
      expect(legacy.items).toStrictEqual(
        [first, second, third].flatMap(({ items }) =>
          items.map(({ id, runId, characters }) => ({ id, runId, characters })),
        ),
      );
      expect(
        (yield* evidence.query({ ...query, runId, limit: 3 })).items.map(({ id }) => id),
      ).toEqual(["message:a", "message:b"]);
      expect((yield* evidence.query({ ...query, runId: RunId.make("absent-run") })).items).toEqual(
        [],
      );
      const legacyFirst = yield* evidence.query({ kind: "message", revision, limit: 1 });
      for (const invalid of [
        { ...query, kind: "run" as const },
        { kind: "message", messageMetadata: true, limit: 1 } as const,
        { ...query, cursor: legacyFirst.nextCursor! },
        { kind: "message", revision, limit: 1, cursor: first.nextCursor! } as const,
      ]) {
        expect((yield* evidence.query(invalid).pipe(Effect.flip)).reason).toBe("invalid-input");
      }
      const otherEvidence = host.bind({
        scope: { ...scope, threadId: sender },
        version: "3",
        isCurrent,
      });
      expect(
        (yield* otherEvidence.query({ ...query, cursor: first.nextCursor! }).pipe(Effect.flip))
          .reason,
      ).toBe("invalid-input");

      for (const version of ["1", "2"] as const) {
        const older = host.bind({ scope, version, isCurrent });
        expect((yield* older.query(query).pipe(Effect.flip)).reason).toBe("undeclared");
        expect((yield* older.query({ kind: "message", limit: 3 })).items).toEqual(legacy.items);
        const worker = host.bindProject({
          projectId: scope.projectId,
          workerId: "provenance",
          version,
          isCurrent,
        });
        const projectThread = yield* worker.thread(scope.threadId);
        if (version === "1") {
          expect((yield* projectThread.query(query).pipe(Effect.flip)).reason).toBe("undeclared");
        } else {
          expect(yield* projectThread.query(query)).toEqual(first);
        }
      }

      const correctedSender = ThreadId.make("corrected-sender");
      yield* commit([
        {
          id: EventId.make("message-provenance-edited"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "message.updated",
          payload: { ...local, senderThreadId: correctedSender },
        },
      ]);
      expect((yield* evidence.query(query).pipe(Effect.flip)).reason).toBe("stale");
      expect(
        (yield* evidence.query({ ...query, cursor: first.nextCursor! }).pipe(Effect.flip)).reason,
      ).toBe("stale");
      const refreshed = yield* evidence.readWorkspace;
      expect(
        (yield* evidence.query({ ...query, revision: refreshed.revision })).items[0]?.message,
      ).toMatchObject({ senderThreadId: correctedSender });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("round-trips nested provider IDs through provenance, cursors and record reads", () =>
    Effect.gen(function* () {
      yield* seed;
      // Escaping the nested ID makes the JSON cursor longer than the ID itself.
      const nested = "a:" + '"'.repeat(2_046);
      yield* commit(
        [nested, "b"].map((id, index) => ({
          id: EventId.make(`updated:nested:${index}`),
          threadId: scope.threadId,
          occurredAt: now,
          type: "message.updated",
          payload: message(id, "private body"),
        })),
      );
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const { revision } = yield* evidence.readWorkspace;
      const query = { kind: "message", messageMetadata: true, revision, limit: 1 } as const;
      const first = yield* evidence.query(query);
      expect(first.items[0]?.id).toBe(nested);
      expect(first.nextCursor!.length).toBeGreaterThan(4_096);
      const page = yield* evidence.query({ ...query, cursor: first.nextCursor! });
      expect(page.items.map((item) => item.id)).toEqual(["b"]);
      expect(page.nextCursor).toBeNull();
      const record = { kind: "message", id: nested, revision, offset: 0, limit: 8_192 } as const;
      expect((yield* evidence.readRecord(record)).completeness).toBe("complete");
      expect(
        (yield* evidence.readRecord({ ...record, id: nested + "x" }).pipe(Effect.flip)).reason,
      ).toBe("invalid-input");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("fails closed on inconsistent or malformed projected message provenance", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* commit(
        ["message:a", "message:b"].map((id) => ({
          id: EventId.make(`updated:${id}`),
          threadId: scope.threadId,
          occurredAt: now,
          type: "message.updated",
          payload: message(id, "private body"),
        })),
      );
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const { revision } = yield* evidence.readWorkspace;
      const query = { kind: "message", messageMetadata: true, revision, limit: 1 } as const;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.threadId', 'wrong-thread')
        WHERE message_id = 'message:b'`;
      expect((yield* evidence.query(query).pipe(Effect.flip)).reason).toBe("internal");
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.threadId', ${scope.threadId},
          '$.linkedSender', json_object('threadId', 'remote-thread'))
        WHERE message_id = 'message:b'`;
      expect((yield* evidence.query(query).pipe(Effect.flip)).reason).toBe("internal");
      expect((yield* evidence.query({ kind: "message", limit: 2 })).items).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "catches up inactive project threads, removes moved/deleted sources and revokes saved capabilities",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        let current = true;
        const worker = host.bindProject({
          projectId: scope.projectId,
          workerId: "indexer",
          isCurrent: Effect.sync(() => current),
        });
        const baseline = yield* worker.readChanges({ limit: 1 });
        expect(baseline.completeness).toBe("resync-required");
        const wake = yield* worker.awaitChange(baseline.cursor).pipe(Effect.forkChild);
        const selected = yield* worker.thread(scope.threadId);
        expect((yield* selected.query({ kind: "thread", limit: 1 })).items[0]?.id).toBe(
          scope.threadId,
        );
        const otherProject = ProjectId.make("other-project");
        yield* createProject(otherProject);
        const otherThread = { ...thread(ThreadId.make("other-thread")), projectId: otherProject };
        yield* commit([
          {
            id: EventId.make("other-thread-created"),
            threadId: otherThread.id,
            occurredAt: now,
            type: "thread.created",
            payload: otherThread,
          },
          {
            id: EventId.make("own-message"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("owned", "Canonical background evidence"),
          },
        ]);
        yield* Fiber.join(wake);
        yield* worker.awaitChange(baseline.cursor);
        expect((yield* worker.thread(otherThread.id).pipe(Effect.flip)).reason).toBe(
          "invalid-scope",
        );
        const first = yield* worker.readChanges({ cursor: baseline.cursor, limit: 1 });
        expect(first.items).toEqual([]);
        expect(first.completeness).toBe("more");
        expect((yield* worker.awaitChange(first.cursor).pipe(Effect.flip)).reason).toBe(
          "invalid-input",
        );
        yield* commit([
          {
            id: EventId.make("late-message"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("late", "After the fixed watermark"),
          },
        ]);
        const skipped = yield* worker.readChanges({ cursor: first.cursor, limit: 1 });
        expect(skipped.items).toEqual([]);
        expect(skipped.completeness).toBe("more");
        const pinned = yield* worker.readChanges({ cursor: skipped.cursor, limit: 1 });
        expect(pinned.watermark).toBe(first.watermark);
        expect(pinned.completeness).toBe("complete");
        expect(pinned.items).toMatchObject([
          { threadId: scope.threadId, eventType: "message.updated", membership: "present" },
        ]);
        const resumed = host.bindProject({
          projectId: scope.projectId,
          workerId: "indexer",
          isCurrent: Effect.succeed(true),
        });
        const caughtUp = yield* resumed.readChanges({ cursor: pinned.cursor, limit: 100 });
        expect(caughtUp.items).toHaveLength(1);
        expect(caughtUp.items[0]?.sequence).toBeGreaterThan(pinned.watermark);
        expect(
          (yield* host
            .bindProject({
              projectId: otherProject,
              workerId: "indexer",
              isCurrent: Effect.succeed(true),
            })
            .readChanges({ cursor: caughtUp.cursor, limit: 1 })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-input");
        expect(
          (yield* host
            .bindProject({
              projectId: scope.projectId,
              workerId: "other-worker",
              isCurrent: Effect.succeed(true),
            })
            .readChanges({ cursor: caughtUp.cursor, limit: 1 })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-input");
        const moved = { ...thread(), projectId: otherProject };
        yield* commit([
          {
            id: EventId.make("thread-moved-project"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.metadata-updated",
            payload: moved,
          },
        ]);
        const removal = yield* worker.readChanges({ cursor: caughtUp.cursor, limit: 100 });
        expect(removal.items).toMatchObject([
          { threadId: scope.threadId, eventType: "thread.metadata-updated", membership: "removed" },
        ]);
        expect((yield* selected.readWorkspace.pipe(Effect.flip)).reason).toBe("invalid-scope");
        const nextOwner = host.bindProject({
          projectId: otherProject,
          workerId: "indexer",
          isCurrent: Effect.sync(() => current),
        });
        const nextCursor = yield* nextOwner.readChanges({ limit: 100 });
        const nextThread = yield* nextOwner.thread(scope.threadId);
        const finalProject = ProjectId.make("final-project");
        yield* createProject(finalProject);
        const movedAgain = { ...moved, projectId: finalProject };
        yield* commit([
          {
            id: EventId.make("thread-moved-again"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.metadata-updated",
            payload: movedAgain,
          },
        ]);
        expect((yield* worker.readChanges({ cursor: caughtUp.cursor, limit: 100 })).items).toEqual(
          removal.items,
        );
        expect(
          (yield* nextOwner.readChanges({ cursor: nextCursor.cursor, limit: 100 })).items,
        ).toMatchObject([
          { threadId: scope.threadId, eventType: "thread.metadata-updated", membership: "removed" },
        ]);
        expect((yield* nextThread.readWorkspace.pipe(Effect.flip)).reason).toBe("invalid-scope");
        const finalOwner = host.bindProject({
          projectId: finalProject,
          workerId: "indexer",
          isCurrent: Effect.sync(() => current),
        });
        const finalCursor = yield* finalOwner.readChanges({ limit: 100 });
        const finalThread = yield* finalOwner.thread(scope.threadId);
        yield* commit([
          {
            id: EventId.make("moved-thread-deleted"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.deleted",
            payload: { ...movedAgain, deletedAt: now },
          },
        ]);
        const deletion = yield* finalOwner.readChanges({ cursor: finalCursor.cursor, limit: 100 });
        expect(deletion.items).toMatchObject([
          { threadId: scope.threadId, eventType: "thread.deleted", membership: "removed" },
        ]);
        expect(
          (yield* finalThread.query({ kind: "message", limit: 1 }).pipe(Effect.flip)).reason,
        ).toBe("invalid-scope");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata(projection_name, schema_version, last_sequence, updated_at)
        VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${deletion.watermark}, ${DateTime.formatIso(now)})`;
        const expired = yield* worker.readChanges({ cursor: baseline.cursor, limit: 100 });
        expect(expired.completeness).toBe("resync-required");
        expect(expired.items).toEqual([]);
        const idle = yield* worker.awaitChange(expired.cursor).pipe(Effect.forkChild);
        yield* Fiber.interrupt(idle);
        current = false;
        expect(
          (yield* worker.readChanges({ cursor: expired.cursor, limit: 1 }).pipe(Effect.flip))
            .reason,
        ).toBe("stale");
        expect((yield* nextThread.readWorkspace.pipe(Effect.flip)).reason).toBe("stale");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("wakes only affected project feeds, including both sides of a thread move", () =>
    Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const destination = ProjectId.make("wake-destination");
      const unrelated = ProjectId.make("wake-unrelated");
      yield* createProject(destination);
      yield* createProject(unrelated);
      const bind = (projectId: ProjectId) =>
        host.bindProject({
          projectId,
          workerId: "wake-test",
          version: "2",
          isCurrent: Effect.succeed(true),
        });
      const a = bind(scope.projectId);
      const b = bind(destination);
      const c = bind(unrelated);
      const aStart = yield* a.readChanges({ limit: 10 });
      const bStart = yield* b.readChanges({ limit: 10 });
      const cStart = yield* c.readChanges({ limit: 10 });
      const aWait = yield* a
        .awaitChange(aStart.cursor)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const cWait = yield* c
        .awaitChange(cStart.cursor)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const globalWait = yield* events
        .awaitApplicationChange(aStart.watermark)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* commit([
        {
          id: EventId.make("wake-only-a"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "message.updated",
          payload: message("wake-only-a", "Only A should read"),
        },
      ]);
      const bWait = yield* b
        .awaitChange(bStart.cursor)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.join(aWait);
      const aPage = yield* a.readChanges({ cursor: aStart.cursor, limit: 10 });
      expect(yield* Fiber.join(globalWait)).toBe(aPage.watermark);
      expect(aPage.items.map(({ eventType }) => eventType)).toEqual(["message.updated"]);
      expect(bWait.pollUnsafe()).toBeUndefined();
      expect(cWait.pollUnsafe()).toBeUndefined();

      yield* commit([
        {
          id: EventId.make("wake-both-owners"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "thread.metadata-updated",
          payload: { ...thread(), projectId: destination },
        },
      ]);
      // A starts its next wait after the move committed. B was already sleeping.
      yield* a.awaitChange(aPage.cursor);
      yield* Fiber.join(bWait);
      expect((yield* a.readChanges({ cursor: aPage.cursor, limit: 10 })).items).toMatchObject([
        { threadId: scope.threadId, membership: "removed" },
      ]);
      const destinationPage = yield* b.readChanges({ cursor: bStart.cursor, limit: 10 });
      expect(
        destinationPage.items.filter((item) => item.eventType === "thread.metadata-updated"),
      ).toMatchObject([{ threadId: scope.threadId, membership: "present" }]);
      expect(cWait.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(cWait);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("requires resync for checkpoints that advanced past a legacy-pruned move", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "project-evidence-reopen-" });
      const dbPath = path.join(temp, "state.sqlite");
      const fileLayer = hostLayer.pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)));
      const previousOwner = ProjectId.make("legacy-previous-owner");
      const destination = ProjectId.make("legacy-destination");
      const workerId = "legacy-checkpoint-indexer";
      const bind = (host: FeatureEvidenceHost.FeatureEvidenceHost["Service"], version: "1" | "2") =>
        host.bindProject({
          projectId: previousOwner,
          workerId,
          version,
          isCurrent: Effect.succeed(true),
        });
      const move = (id: string, projectId: ProjectId) =>
        commit([
          {
            id: EventId.make(id),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.metadata-updated",
            payload: { ...thread(), projectId },
          },
        ]);
      const versions = ["1", "2"] as const;
      const checkpoints = yield* Effect.gen(function* () {
        yield* seed;
        yield* createProject(previousOwner);
        yield* createProject(destination);
        yield* move("legacy-move-to-previous-owner", previousOwner);
        yield* commit([
          {
            id: EventId.make("legacy-retained-head"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("legacy-retained-head", "Stream head retained by the old pruner"),
          },
        ]);
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        expect(
          (yield* (yield* bind(host, "2").thread(scope.threadId)).readWorkspace).scope.projectId,
        ).toBe(previousOwner);
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const prunedThrough = yield* events.latestApplicationSequence;
        const sql = yield* SqlClient.SqlClient;
        // This is the old pruner's persisted output and migration 150's coverage watermark.
        yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
          VALUES
            (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${prunedThrough}, ${DateTime.formatIso(now)}),
            ('execution-evidence-covered-after', 1, ${prunedThrough}, ${DateTime.formatIso(now)})`;
        yield* sql`DELETE FROM orchestration_events WHERE event_id = 'legacy-move-to-previous-owner'`;
        yield* move("legacy-move-away", destination);
        const afterSequence = yield* events.latestApplicationSequence;
        expect(afterSequence).toBeGreaterThan(prunedThrough);
        yield* createProject(ProjectId.make("after-missed-removal"));
        // The old reader returned an empty complete page and advanced to this move.
        return versions.map((version) => ({
          version,
          cursor: JSON.stringify({
            environmentId: scope.environmentId,
            projectId: previousOwner,
            workerId,
            metadataVersion: "2",
            afterSequence,
            throughSequence: null,
            ...(version === "2" ? { evidenceVersion: "2", coveredAfter: prunedThrough } : {}),
          }),
        }));
      }).pipe(Effect.provide(fileLayer));

      yield* Effect.gen(function* () {
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        for (const { version, cursor } of checkpoints) {
          const worker = bind(host, version);
          const reset = yield* worker.readChanges({ cursor, limit: 10 });
          expect(reset.completeness).toBe("resync-required");
          expect(reset.items).toEqual([]);
          expect((yield* worker.awaitChange(cursor).pipe(Effect.flip)).reason).toBe("stale");
          expect((yield* worker.thread(scope.threadId).pipe(Effect.flip)).reason).toBe(
            "invalid-scope",
          );
          const resumed = yield* worker.readChanges({ cursor: reset.cursor, limit: 10 });
          expect(resumed.completeness).toBe("complete");
          expect(resumed.items).toEqual([]);
          yield* move(`legacy-return-${version}`, previousOwner);
          yield* worker.awaitChange(resumed.cursor);
          expect(
            (yield* worker.readChanges({ cursor: resumed.cursor, limit: 10 })).items,
          ).toMatchObject([{ threadId: scope.threadId, membership: "present" }]);
          yield* move(`legacy-leave-${version}`, destination);
        }
      }).pipe(Effect.provide(fileLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("wakes a caught-up v2 project cursor once when pruning lands on that cursor", () =>
    Effect.gen(function* () {
      const laterId = ThreadId.make("prune-floor-later");
      yield* createProject(scope.projectId);
      yield* commit([
        {
          id: EventId.make("prune-floor-thread"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "thread.created",
          payload: thread(),
        },
        {
          id: EventId.make("prune-floor-later-thread"),
          threadId: laterId,
          occurredAt: now,
          type: "thread.created",
          payload: thread(laterId),
        },
        {
          id: EventId.make("prune-floor-later-message"),
          threadId: laterId,
          occurredAt: now,
          type: "message.updated",
          payload: message("prune-floor-later-message", "Activity after the quiet thread", laterId),
        },
      ]);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const bind = (workerId: string, version: "1" | "2") =>
        host.bindProject({
          projectId: scope.projectId,
          workerId,
          version,
          isCurrent: Effect.succeed(true),
        });
      const catchUp = (worker: FeatureProjectEvidence["Service"]) =>
        Effect.gen(function* () {
          const opened = yield* worker.readChanges({ limit: 100 });
          expect(opened.completeness).toBe("resync-required");
          let page = yield* worker.readChanges({ cursor: opened.cursor, limit: 100 });
          while (page.completeness === "more")
            page = yield* worker.readChanges({ cursor: page.cursor, limit: 100 });
          expect(page.completeness).toBe("complete");
          expect(page.items).toEqual([]);
          return page;
        });
      const current = bind("prune-floor", "2");
      const legacy = bind("prune-floor-v1", "1");
      const owner = bind("prune-floor-owner", "2");
      const settled = yield* catchUp(current);
      const legacySettled = yield* catchUp(legacy);
      const ownerSettled = yield* catchUp(owner);
      const quiet = yield* current.thread(scope.threadId);
      const before = yield* quiet.readWorkspace;
      expect(before.watermark).toBe(settled.watermark);
      expect(before.revision).not.toBe(
        `core:${OrchestrationEventStore.THREAD_METADATA_VERSION}:${settled.watermark}`,
      );
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata(projection_name, schema_version, last_sequence, updated_at)
          VALUES ('thread-projections', 1, ${settled.watermark}, ${DateTime.formatIso(now)})`;
      yield* maintenance.pruneEventStore();
      const firstWait = yield* current
        .awaitChange(settled.cursor)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const legacyFirstWait = yield* legacy
        .awaitChange(legacySettled.cursor)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("24 hours");
      yield* maintenance.pruneEventStore();
      expect(yield* events.prunedThroughSequence).toBe(settled.watermark);
      expect(yield* events.latestApplicationSequence).toBe(settled.watermark);
      expect(yield* events.executionEvidenceCoveredAfter).toBe(0);
      const canonical = yield* quiet.readWorkspace;
      expect(canonical.watermark).toBe(settled.watermark);
      expect(canonical.revision).toBe(
        `core:${OrchestrationEventStore.THREAD_METADATA_VERSION}:${settled.watermark}`,
      );
      expect(canonical.revision).not.toBe(before.revision);
      expect(firstWait.pollUnsafe()?._tag).toBe("Success");
      expect(legacyFirstWait.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(legacyFirstWait);

      const reset = yield* current.readChanges({ cursor: settled.cursor, limit: 100 });
      expect(reset.completeness).toBe("resync-required");
      expect(reset.items).toEqual([]);
      expect((yield* current.awaitChange(settled.cursor).pipe(Effect.flip)).reason).toBe("stale");
      const bound = yield* current.readChanges({ cursor: reset.cursor, limit: 100 });
      expect(bound.completeness).toBe("complete");
      expect(bound.items).toEqual([]);
      const sameFloor = yield* current.readChanges({ cursor: bound.cursor, limit: 100 });
      expect(sameFloor.completeness).toBe("complete");
      expect(sameFloor.items).toEqual([]);
      expect(sameFloor.cursor).toBe(bound.cursor);
      expect((yield* quiet.readWorkspace).revision).toBe(canonical.revision);

      const fresh = bind("prune-floor-fresh", "2");
      const freshOpen = yield* fresh.readChanges({ limit: 100 });
      expect(freshOpen.completeness).toBe("resync-required");
      const freshSettled = yield* fresh.readChanges({ cursor: freshOpen.cursor, limit: 100 });
      expect(freshSettled.completeness).toBe("complete");
      expect(freshSettled.items).toEqual([]);
      expect((yield* (yield* fresh.thread(scope.threadId)).readWorkspace).revision).toBe(
        canonical.revision,
      );

      const issued = JSON.parse(bound.cursor) as Record<string, unknown>;
      expect(issued.prunedThrough).toBe(settled.watermark);
      delete issued.prunedThrough;
      const upgraded = yield* current.readChanges({
        cursor: JSON.stringify(issued),
        limit: 100,
      });
      expect(upgraded.completeness).toBe("resync-required");
      expect(upgraded.items).toEqual([]);
      const upgradedAgain = yield* current.readChanges({ cursor: upgraded.cursor, limit: 100 });
      expect(upgradedAgain.completeness).toBe("complete");
      expect(upgradedAgain.cursor).toBe(bound.cursor);

      const legacyPage = yield* legacy.readChanges({ cursor: legacySettled.cursor, limit: 100 });
      expect(legacyPage.completeness).toBe("complete");
      expect(legacyPage.items).toEqual([]);
      const waiting = yield* current
        .awaitChange(bound.cursor)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const legacyWaiting = yield* legacy
        .awaitChange(legacyPage.cursor)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* maintenance.pruneEventStore();
      expect(waiting.pollUnsafe()).toBeUndefined();
      expect(legacyWaiting.pollUnsafe()).toBeUndefined();
      yield* commit([
        {
          id: EventId.make("prune-floor-follow-up-a"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "message.updated",
          payload: message("prune-floor-follow-up-a", "First follow-up"),
        },
        {
          id: EventId.make("prune-floor-follow-up-b"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "message.updated",
          payload: message("prune-floor-follow-up-b", "Second follow-up"),
        },
      ]);
      yield* Fiber.join(waiting);
      yield* Fiber.join(legacyWaiting);
      const firstPage = yield* current.readChanges({ cursor: bound.cursor, limit: 1 });
      expect(firstPage.completeness).toBe("more");
      expect(firstPage.items).toMatchObject([
        { eventType: "message.updated", threadId: scope.threadId, membership: "present" },
      ]);
      const secondPage = yield* current.readChanges({ cursor: firstPage.cursor, limit: 1 });
      expect(secondPage.completeness).toBe("complete");
      expect(secondPage.items).toMatchObject([
        { eventType: "message.updated", threadId: scope.threadId, membership: "present" },
      ]);
      expect(
        (yield* legacy.readChanges({ cursor: legacyPage.cursor, limit: 100 })).items,
      ).toMatchObject([
        { eventType: "message.updated", membership: "present" },
        { eventType: "message.updated", membership: "present" },
      ]);

      const replayed = yield* owner.readChanges({ cursor: ownerSettled.cursor, limit: 100 });
      expect(replayed.completeness).toBe("complete");
      expect(replayed.items.map((item) => item.eventType)).toEqual([
        "message.updated",
        "message.updated",
      ]);
      const elsewhere = ProjectId.make("prune-floor-elsewhere");
      yield* createProject(elsewhere);
      // Databases pruned before retaining previous owners may be missing the old membership.
      yield* sql`UPDATE orchestration_v2_projection_metadata SET last_sequence = ${settled.watermark}
        WHERE projection_name = ${OrchestrationEventStore.LEGACY_THREAD_PROJECT_PRUNED_THROUGH}`;
      const retained = { ...thread(laterId), title: "Still in the pruned project" };
      yield* commit([
        {
          id: EventId.make("prune-floor-retitle"),
          threadId: laterId,
          occurredAt: now,
          type: "thread.metadata-updated",
          payload: retained,
        },
        {
          id: EventId.make("prune-floor-move"),
          threadId: laterId,
          occurredAt: now,
          type: "thread.metadata-updated",
          payload: { ...retained, projectId: elsewhere },
        },
      ]);
      const removal = yield* owner.readChanges({ cursor: replayed.cursor, limit: 100 });
      expect(removal.completeness).toBe("resync-required");
      expect(removal.items).toEqual([]);
      const ownerBound = yield* owner.readChanges({ cursor: removal.cursor, limit: 100 });
      expect(ownerBound.completeness).toBe("complete");
      expect(ownerBound.items).toEqual([]);
      expect((yield* owner.thread(laterId).pipe(Effect.flip)).reason).toBe("invalid-scope");
    }).pipe(
      Effect.provide(
        Layer.merge(hostLayer, ProjectionMaintenance.layer).pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect(
    "fences canonical revisions, pruning and deletion in the final context transaction",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sql = yield* SqlClient.SqlClient;
        const evidence = host.bind({ scope, isCurrent: Effect.succeed(true) });
        const first = yield* evidence.readWorkspace;
        const source = {
          pluginId: "example/evidence",
          scope,
          evidenceVersion: "1" as const,
          revision: first.revision,
        };
        expect(yield* deliveries.checkSources([source])).toEqual([]);
        yield* commit([
          {
            ...event("changed-message", {
              type: "message.updated",
              payload: message("message:changed", "Canonical edit."),
            }),
            type: "message.updated",
            payload: message("message:changed", "Canonical edit."),
          },
        ]);
        expect(yield* deliveries.checkSources([source])).toEqual([source]);
        const current = { ...source, revision: (yield* evidence.readWorkspace).revision };
        expect(yield* deliveries.checkSources([current])).toEqual([]);
        yield* sql`INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, 500, '2026-12-01T00:00:00.000Z')
        ON CONFLICT (projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
        expect(yield* deliveries.checkSources([current])).toEqual([current]);
        const pruned = { ...source, revision: (yield* evidence.readWorkspace).revision };
        expect(pruned.revision).toBe("core:2:500");
        expect(yield* deliveries.checkSources([pruned])).toEqual([]);
        yield* sql`UPDATE projection_projects SET deleted_at = '2026-12-01T00:00:00.000Z'
        WHERE project_id = ${scope.projectId}`;
        expect(yield* deliveries.checkSources([pruned])).toEqual([pruned]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("pages compactions, file changes, active tools and finished tools independently", () =>
    Effect.gen(function* () {
      yield* seed;
      const otherRunId = RunId.make("other-run");
      const foreignThreadId = ThreadId.make("foreign-thread");
      const command = {
        type: "command_execution",
        input: "test",
        output: "x".repeat(32_768),
      } as const;
      const change = { type: "file_change", fileName: "index.ts" } as const;
      const checkpoint = {
        type: "checkpoint",
        checkpointId: CheckpointId.make("checkpoint"),
        scopeId: CheckpointScopeId.make("scope"),
        files: [],
      } as const;
      const fileSearch = { type: "file_search", pattern: "src/**/*.ts" } as const;
      const webSearch = { type: "web_search", patterns: ["vitest"] } as const;
      const tool = { type: "dynamic_tool", toolName: "fixture", input: {} } as const;
      const failed = {
        ...command,
        status: "failed",
        output: "No matching tests.\n",
        exitCode: 1,
      } as const;
      const items = [
        ["1-command", command],
        ["2-other-run", { ...change, runId: otherRunId }],
        ["5-checkpoint", checkpoint],
        ["4-command", { ...command, status: "running" }],
        ["3-change", change],
        ["6-failed-command", failed],
        ["7-pending-search", { ...fileSearch, status: "pending" }],
        ["7-web-search", { ...webSearch, status: "failed" }],
        ["8-cancelled-search", { ...fileSearch, status: "cancelled" }],
        ["8-waiting-search", { ...webSearch, status: "waiting" }],
        ["9-idle-tool", { ...tool, status: "idle" }],
        ["9-interrupted-tool", { ...tool, status: "interrupted" }],
        ["91-reasoning", { type: "reasoning", text: "fixture", streaming: false }],
        ["92-other-run-command", { ...command, runId: otherRunId }],
        ["93-foreign-command", { ...command, threadId: foreignThreadId }],
        ["94-start", { type: "compaction", driver: null, status: "running", completedAt: null }],
        ["95-failure", { type: "compaction", driver: null, status: "failed" }],
        ["96-complete", { type: "compaction", driver: null, afterTokenCount: 105 }],
        [
          "96-late-start",
          {
            id: TurnItemId.make("96-complete"),
            type: "compaction",
            driver: null,
            updatedAt: DateTime.subtract(now, { seconds: 1 }),
            status: "running",
            completedAt: null,
          },
        ],
        ["97-cancel", { type: "compaction", driver: null, status: "interrupted" }],
        ["98-other", { type: "compaction", driver: null, runId: otherRunId }],
        ["99-foreign", { type: "compaction", driver: null, threadId: foreignThreadId }],
      ] as const;
      yield* commit([
        {
          id: EventId.make("foreign-thread"),
          threadId: foreignThreadId,
          occurredAt: now,
          type: "thread.created",
          payload: thread(foreignThreadId),
        },
        ...items.map<OrchestrationV2DomainEvent>(([id, detail], ordinal) => ({
          id: EventId.make(id),
          threadId: "threadId" in detail ? detail.threadId : scope.threadId,
          occurredAt: now,
          type: "turn-item.updated",
          payload: {
            id: TurnItemId.make(id),
            threadId: scope.threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            ...detail,
          },
        })),
      ]);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const binding = { scope, isCurrent: Effect.succeed(true) };
      const evidence = host.bind({ ...binding, version: "3" });
      const threadChanges = yield* evidence.query({
        kind: "turn-item",
        turnItemFilter: "file-changes",
        limit: 10,
      });
      expect(threadChanges.items.map(({ id }) => id)).toEqual([
        "2-other-run",
        "3-change",
        "5-checkpoint",
      ]);
      const all = { kind: "turn-item", runId, limit: 1 } as const;
      const compactions = { ...all, turnItemFilter: "compactions", limit: 2 } as const;
      const recent = yield* evidence.query(compactions);
      expect(recent.items.map(({ id }) => id)).toEqual(["94-start", "95-failure"]);
      expect(recent.items.map((row) => row.turnItemStatus)).toEqual(["running", "failed"]);
      expect(recent.items[0]?.turnItemUpdatedAt).toBe(DateTime.formatIso(now));
      const rest = yield* evidence.query({ ...compactions, cursor: recent.nextCursor! });
      expect(rest.items.map(({ id }) => id)).toEqual(["96-complete", "97-cancel"]);
      expect(rest.completeness).toBe("complete");
      const compacted = yield* evidence.readRecord({
        kind: "turn-item",
        id: "96-complete",
        revision: rest.revision,
        offset: 0,
        limit: 8192,
      });
      expect(yield* decodeTurnItem(compacted.json)).toMatchObject({
        type: "compaction",
        status: "completed",
        afterTokenCount: 105,
      });
      const filtered = { ...all, turnItemFilter: "file-changes" } as const;
      const active = { ...all, turnItemFilter: "active-tools" } as const;
      const activePage = yield* evidence.query({ ...active, limit: 10 });
      expect(activePage.items.map(({ id }) => id)).toEqual([
        "4-command",
        "7-pending-search",
        "8-waiting-search",
      ]);
      const first = yield* evidence.query(filtered);
      expect(first.items).toMatchObject([{ id: "3-change", runId }]);
      expect(first.completeness).toBe("more");
      const second = yield* evidence.query({ ...filtered, cursor: first.nextCursor! });
      expect(second.items).toMatchObject([{ id: "5-checkpoint", runId }]);
      expect(second.revision).toBe(first.revision);
      expect(second.nextCursor).toBeNull();
      expect(second.completeness).toBe("complete");
      const unfiltered = yield* evidence.query(all);
      expect(unfiltered.items).toMatchObject([{ id: "1-command", runId }]);

      const finished = { ...all, turnItemFilter: "finished-tools", limit: 3 } as const;
      const finishedFirst = yield* evidence.query(finished);
      expect(finishedFirst.items.map(({ id }) => id)).toEqual([
        "1-command",
        "6-failed-command",
        "7-web-search",
      ]);
      expect(finishedFirst.completeness).toBe("more");
      const finishedCursor = finishedFirst.nextCursor!;
      const finishedSecond = yield* evidence.query({ ...finished, cursor: finishedCursor });
      expect(finishedSecond.items.map(({ id }) => id)).toEqual([
        "8-cancelled-search",
        "9-interrupted-tool",
      ]);
      expect(finishedSecond.revision).toBe(finishedFirst.revision);
      expect(finishedSecond.nextCursor).toBeNull();
      expect(finishedSecond.completeness).toBe("complete");
      expect(
        (yield* evidence.query({
          kind: "turn-item",
          turnItemFilter: "finished-tools",
          limit: 10,
        })).items.map(({ id }) => id),
      ).toEqual([
        "1-command",
        "6-failed-command",
        "7-web-search",
        "8-cancelled-search",
        "9-interrupted-tool",
        "92-other-run-command",
      ]);

      const record = yield* evidence.readRecord({
        kind: "turn-item",
        id: "6-failed-command",
        revision: finishedFirst.revision,
        offset: 0,
        limit: 8_192,
      });
      expect(record.encoding).toBe("orchestration-v2-json");
      expect(yield* decodeTurnItem(record.json)).toMatchObject({
        id: "6-failed-command",
        runId,
        ...failed,
      });

      for (const invalid of [
        { ...all, cursor: first.nextCursor! },
        { ...all, cursor: recent.nextCursor! },
        { ...compactions, cursor: finishedCursor },
        { ...compactions, kind: "message" as const },
        { ...active, cursor: first.nextCursor! },
        { ...filtered, cursor: unfiltered.nextCursor! },
        { ...filtered, kind: "message" as const },
        { ...filtered, activeOnly: true as const },
        { ...finished, cursor: first.nextCursor! },
        { ...all, cursor: finishedCursor },
        { ...filtered, cursor: finishedCursor },
        { ...active, cursor: finishedCursor },
        { ...finished, runId: otherRunId, cursor: finishedCursor },
        { ...finished, kind: "message" as const },
        { ...finished, turnItemFilter: "finished-tool" as never },
      ]) {
        expect((yield* evidence.query(invalid).pipe(Effect.flip)).reason).toBe("invalid-input");
      }
      for (const version of ["1", "2"] as const) {
        const older = host.bind({ ...binding, version });
        expect((yield* older.query(filtered).pipe(Effect.flip)).reason).toBe("undeclared");
        expect((yield* older.query(finished).pipe(Effect.flip)).reason).toBe("undeclared");
        expect((yield* older.query(all)).items).toEqual(unfiltered.items);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "pages exact persisted sources and refuses mixed revisions, foreign ids and escaped cursors",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const foreignThreadId = ThreadId.make("foreign-thread");
        const large = message("message:b", "canonical output 🙂\n".repeat(2_000));
        yield* commit([
          {
            ...event("foreign-thread", {
              type: "thread.created",
              payload: thread(foreignThreadId),
            }),
            threadId: foreignThreadId,
            type: "thread.created",
            payload: thread(foreignThreadId),
          },
          {
            id: EventId.make("message-a"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("message:a", "first"),
          },
          {
            id: EventId.make("message-b"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: large,
          },
          {
            id: EventId.make("message-foreign"),
            threadId: foreignThreadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("message:foreign", "private", foreignThreadId),
          },
          {
            id: EventId.make("run-created"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "run.created",
            payload: {
              id: runId,
              threadId: scope.threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "fixture" },
              providerThreadId: null,
              userMessageId: MessageId.make("message:a"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("answer"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make("answer"),
              threadId: scope.threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: large.id,
              phase: "final_answer",
              text: large.text,
              streaming: false,
            },
          },
        ]);
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        let current = true;
        const evidence = host.bind({ scope, version: "2", isCurrent: Effect.sync(() => current) });
        const threadPage = yield* evidence.query({ kind: "thread", limit: 1 });
        expect(threadPage.items).toMatchObject([{ id: scope.threadId, runId: null }]);
        const threadRecord = yield* evidence.readRecord({
          kind: "thread",
          id: scope.threadId,
          revision: threadPage.revision,
          offset: 0,
          limit: 8_192,
        });
        const canonicalThread = yield* decodeThread(threadRecord.json);
        expect(canonicalThread.linkedPullRequest).toEqual(thread().linkedPullRequest);
        expect(canonicalThread.lineage).toEqual(thread().lineage);
        expect(
          (yield* host
            .bind({ scope, version: "1", isCurrent: Effect.succeed(true) })
            .query({ kind: "thread", limit: 1 })
            .pipe(Effect.flip)).reason,
        ).toBe("undeclared");
        expect(
          (yield* evidence.query({ kind: "thread", runId, limit: 1 }).pipe(Effect.flip)).reason,
        ).toBe("invalid-input");
        const first = yield* evidence.query({ kind: "message", runId, limit: 1 });
        expect(first.items.map((item) => item.id)).toEqual(["message:a"]);
        expect(first.completeness).toBe("more");
        const second = yield* evidence.query({
          kind: "message",
          runId,
          limit: 1,
          cursor: first.nextCursor!,
        });
        expect(second.items.map((item) => item.id)).toEqual([large.id]);
        expect(second.completeness).toBe("complete");
        expect(second.nextCursor).toBeNull();
        expect((yield* evidence.query({ kind: "run", runId, limit: 1 })).items[0]?.id).toBe(runId);
        expect((yield* evidence.query({ kind: "turn-item", runId, limit: 1 })).items[0]?.id).toBe(
          "answer",
        );

        let offset: number | null = 0;
        let json = "";
        let chunks = 0;
        while (offset !== null) {
          const chunk: FeatureEvidenceRecord = yield* evidence.readRecord({
            kind: "message",
            id: large.id,
            revision: first.revision,
            offset,
            limit: 8_192,
          });
          expect(new TextEncoder().encode(chunk.json).byteLength).toBeLessThanOrEqual(32_768);
          expect(chunk.completeness).toBe(chunk.nextOffset === null ? "complete" : "more");
          json += chunk.json;
          offset = chunk.nextOffset;
          chunks += 1;
        }
        expect(chunks).toBeGreaterThan(1);
        const decoded = yield* decodeMessage(json);
        expect(decoded.text).toBe(large.text);
        const foreign = yield* Effect.result(
          evidence.readRecord({
            kind: "message",
            id: "message:foreign",
            revision: first.revision,
            offset: 0,
            limit: 1,
          }),
        );
        expect(Result.isFailure(foreign) && foreign.failure.reason).toBe("not-found");
        const escaped = yield* Effect.result(
          host
            .bind({
              scope: { ...scope, threadId: foreignThreadId },
              isCurrent: Effect.succeed(true),
            })
            .query({ kind: "message", runId, limit: 1, cursor: first.nextCursor! }),
        );
        expect(Result.isFailure(escaped) && escaped.failure.reason).toBe("invalid-input");
        for (const invalidScope of [
          { ...scope, projectId: ProjectId.make("other-project") },
          { ...scope, environmentId: EnvironmentId.make("other-environment") },
        ]) {
          const refused = yield* Effect.result(
            host.bind({ scope: invalidScope, isCurrent: Effect.succeed(true) }).readWorkspace,
          );
          expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-scope");
        }
        yield* commit([
          {
            id: EventId.make("edit-message"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: { ...large, text: "edited" },
          },
        ]);
        const stalePage = yield* Effect.result(
          evidence.query({ kind: "message", runId, limit: 1, cursor: first.nextCursor! }),
        );
        const staleRecord = yield* Effect.result(
          evidence.readRecord({
            kind: "message",
            id: large.id,
            revision: first.revision,
            offset: 0,
            limit: 1,
          }),
        );
        expect(Result.isFailure(stalePage) && stalePage.failure.reason).toBe("stale");
        expect(Result.isFailure(staleRecord) && staleRecord.failure.reason).toBe("stale");
        const beforeLink = yield* evidence.readWorkspace;
        const link = {
          host: "github.com",
          repository: "example/repo",
          number: 7,
          url: "https://github.com/example/repo/pull/7",
          source: "manual" as const,
          linkedAt: DateTime.formatIso(now),
          snapshot: null,
          stack: null,
        };
        yield* commit([
          {
            id: EventId.make("link-pr"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.pull-request-link-updated",
            payload: link,
          },
        ]);
        expect(
          (yield* evidence
            .readRecord({
              kind: "thread",
              id: scope.threadId,
              revision: beforeLink.revision,
              offset: 0,
              limit: 8_192,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("stale");
        const linkedPage = yield* evidence.query({ kind: "thread", limit: 1 });
        const linkedRecord = yield* evidence.readRecord({
          kind: "thread",
          id: scope.threadId,
          revision: linkedPage.revision,
          offset: 0,
          limit: 8_192,
        });
        const linkedThread = yield* decodeThread(linkedRecord.json);
        expect(linkedThread.pullRequests).toContainEqual(link);
        current = false;
        const closed = yield* Effect.result(evidence.readWorkspace);
        expect(Result.isFailure(closed) && closed.failure.reason).toBe("stale");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "replays scoped lifecycle metadata through a fixed watermark and requires resync after pruning",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, isCurrent: Effect.succeed(true) });
        const baseline = yield* evidence.readWorkspace;
        const first = yield* evidence.readChanges({ afterSequence: 0, limit: 1 });
        expect(first.completeness).toBe("more");
        expect(first.items[0]?.subject).toBe("project");
        const moved = { ...thread(), worktreePath: "/workspace/worktree", branch: "feature" };
        yield* commit([
          {
            id: EventId.make("workspace-moved"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.metadata-updated",
            payload: moved,
          },
        ]);
        const pinned = yield* evidence.readChanges({
          afterSequence: first.nextSequence,
          throughSequence: first.throughSequence,
          limit: 100,
        });
        expect(pinned.completeness).toBe("complete");
        expect(pinned.items.map((item) => item.eventType)).toEqual(["thread.created"]);
        const workspace = yield* evidence.readWorkspace;
        expect(workspace.cwd).toBe("/workspace/worktree");
        expect(workspace.revision).not.toBe(baseline.revision);
        const caughtUp = yield* evidence.readChanges({
          afterSequence: pinned.nextSequence,
          limit: 100,
        });
        expect(caughtUp.items.map((item) => item.eventType)).toEqual(["thread.metadata-updated"]);
        yield* commit([
          {
            id: EventId.make("thread-deleted"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.deleted",
            payload: { ...moved, deletedAt: now },
          },
        ]);
        const tombstone = yield* evidence.readWorkspace;
        expect(tombstone.threadDeleted).toBe(true);
        const deletion = yield* evidence.readChanges({
          afterSequence: caughtUp.nextSequence,
          limit: 100,
        });
        expect(deletion.items.map((item) => item.eventType)).toEqual(["thread.deleted"]);
        const refused = yield* Effect.result(evidence.query({ kind: "message", limit: 1 }));
        expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-scope");
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM orchestration_events WHERE sequence <= ${deletion.throughSequence}`;
            yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata(projection_name, schema_version, last_sequence, updated_at)
          VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${deletion.throughSequence}, ${DateTime.formatIso(now)})`;
          }),
        );
        const expired = yield* evidence.readChanges({
          afterSequence: baseline.watermark,
          limit: 100,
        });
        expect(expired.completeness).toBe("resync-required");
        expect(expired.items).toEqual([]);
        expect(expired.nextSequence).toBe(baseline.watermark);
        expect((yield* evidence.readWorkspace).revision).toBe(tombstone.revision);
        const current = yield* evidence.readChanges({
          afterSequence: deletion.throughSequence,
          limit: 100,
        });
        expect(current.completeness).toBe("complete");
        expect(current.items).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "delivers offline execution revocation, rollback and coverage restarts to a returning project worker",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const foreignProject = ProjectId.make("offline-foreign-project");
        yield* createProject(foreignProject);
        const childId = ThreadId.make("offline-child");
        const sourceId = ThreadId.make("offline-foreign-source");
        for (const payload of [thread(childId), { ...thread(sourceId), projectId: foreignProject }])
          yield* commit([
            {
              id: EventId.make(`created:${payload.id}`),
              threadId: payload.id,
              occurredAt: now,
              type: "thread.created",
              payload,
            },
          ]);
        const provider: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("offline-provider"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerSessionId: null,
          appThreadId: scope.threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [{ taskId: "background", kind: "command", awaited: true }],
          createdAt: now,
          updatedAt: now,
        };
        yield* commit([
          {
            id: EventId.make("provider-attached"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "provider-thread.updated",
            payload: provider,
          },
        ]);
        const reassign = (id: string, appThreadId: ThreadId) =>
          commit([
            {
              id: EventId.make(id),
              threadId: sourceId,
              occurredAt: now,
              type: "provider-thread.updated",
              payload: { ...provider, appThreadId },
            },
          ]);
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sql = yield* SqlClient.SqlClient;
        const workerId = JSON.stringify(["example/indexer", "indexer"]);
        const startGeneration = Effect.fn("EvidenceTest.startGeneration")(function* () {
          let running = true;
          const closed = yield* Deferred.make<void>();
          const worker = host.bindProject({
            projectId: scope.projectId,
            workerId,
            version: "2",
            isCurrent: Effect.sync(() => running),
            awaitClosed: Deferred.await(closed),
          });
          const stop = Effect.sync(() => {
            running = false;
          }).pipe(Effect.andThen(Deferred.succeed(closed, undefined)));
          return { worker, stop };
        });
        const collect = Effect.fn("EvidenceTest.collect")(function* (
          worker: FeatureProjectEvidence["Service"],
          threadId: ThreadId,
        ) {
          const evidence = yield* worker.thread(threadId);
          const page = yield* evidence.query({
            kind: "provider-thread",
            activeOnly: true,
            limit: 10,
          });
          return {
            evidence,
            source: {
              pluginId: "example/indexer",
              scope: { ...scope, threadId },
              evidenceVersion: "3" as const,
              revision: page.revision,
            },
            ids: page.items.map((item) => item.id),
          };
        });
        const cache = { cursor: "", revision: "" };

        const first = yield* startGeneration();
        cache.cursor = (yield* first.worker.readChanges({ limit: 10 })).cursor;
        const firstOwn = yield* collect(first.worker, scope.threadId);
        const firstChild = yield* collect(first.worker, childId);
        expect(firstOwn.ids).toEqual([provider.id]);
        expect(firstChild.ids).toEqual([]);
        cache.revision = firstOwn.source.revision;
        const parked = yield* first.worker.awaitChange(cache.cursor).pipe(Effect.forkChild);
        yield* first.stop;
        expect((yield* Fiber.join(parked).pipe(Effect.flip)).reason).toBe("stale");
        expect((yield* firstOwn.evidence.readWorkspace.pipe(Effect.flip)).reason).toBe("stale");

        yield* reassign("provider-revoked", childId);
        const revoked = yield* startGeneration();
        yield* revoked.worker.awaitChange(cache.cursor);
        const revocation = yield* revoked.worker.readChanges({ cursor: cache.cursor, limit: 10 });
        expect(revocation.completeness).toBe("complete");
        expect(
          revocation.items
            .map(({ threadId, eventType, membership }) => ({ threadId, eventType, membership }))
            .toSorted((left, right) => left.threadId!.localeCompare(right.threadId!)),
        ).toEqual(
          [scope.threadId, childId]
            .toSorted((left, right) => left.localeCompare(right))
            .map((threadId) => ({
              threadId,
              eventType: "execution-evidence.invalidated",
              membership: "present",
            })),
        );
        expect((yield* revoked.worker.thread(sourceId).pipe(Effect.flip)).reason).toBe(
          "invalid-scope",
        );
        expect(yield* deliveries.checkSources([firstOwn.source, firstChild.source])).toEqual([
          firstOwn.source,
          firstChild.source,
        ]);
        const revokedOwn = yield* collect(revoked.worker, scope.threadId);
        expect(
          (yield* revokedOwn.evidence
            .readRecord({
              kind: "provider-thread",
              id: provider.id,
              revision: cache.revision,
              offset: 0,
              limit: 100,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("stale");
        const revokedChild = yield* collect(revoked.worker, childId);
        expect(revokedOwn.ids).toEqual([]);
        expect(revokedChild.ids).toEqual([provider.id]);
        expect(yield* deliveries.checkSources([revokedOwn.source, revokedChild.source])).toEqual(
          [],
        );
        cache.cursor = revocation.cursor;
        cache.revision = revokedOwn.source.revision;
        yield* revoked.stop;

        yield* reassign("provider-rolled-back", scope.threadId);
        const rolledBack = yield* startGeneration();
        const rollback = yield* rolledBack.worker.readChanges({ cursor: cache.cursor, limit: 10 });
        expect(rollback.items.map((item) => item.threadId).toSorted()).toEqual(
          [scope.threadId, childId].toSorted(),
        );
        expect(rollback.items.every((item) => item.sequence > revocation.watermark)).toBe(true);
        expect(yield* deliveries.checkSources([revokedOwn.source, firstOwn.source])).toEqual([
          revokedOwn.source,
          firstOwn.source,
        ]);
        const restoredOwn = yield* collect(rolledBack.worker, scope.threadId);
        expect(restoredOwn.ids).toEqual([provider.id]);
        expect((yield* collect(rolledBack.worker, childId)).ids).toEqual([]);
        cache.cursor = rollback.cursor;
        cache.revision = restoredOwn.source.revision;
        yield* rolledBack.stop;

        // Simulate a projection upgrade that moves coverage past the saved cursor.
        yield* createProject(ProjectId.make("offline-later-project"));
        yield* sql`UPDATE orchestration_v2_projection_metadata
          SET last_sequence = (SELECT MAX(sequence) FROM orchestration_events)
          WHERE projection_name = 'execution-evidence-covered-after'`;
        const restarted = yield* startGeneration();
        expect((yield* restarted.worker.awaitChange(cache.cursor).pipe(Effect.flip)).reason).toBe(
          "stale",
        );
        const restart = yield* restarted.worker.readChanges({ cursor: cache.cursor, limit: 10 });
        expect(restart.completeness).toBe("resync-required");
        expect(restart.items).toEqual([]);
        expect(yield* deliveries.checkSources([restoredOwn.source])).toEqual([restoredOwn.source]);
        const resumed = yield* restarted.worker.readChanges({ cursor: restart.cursor, limit: 10 });
        expect(resumed.completeness).toBe("complete");
        expect(resumed.items).toEqual([]);
        const refreshed = yield* collect(restarted.worker, scope.threadId);
        expect(refreshed.ids).toEqual([provider.id]);
        expect(refreshed.source.revision).not.toBe(cache.revision);
        expect(yield* deliveries.checkSources([refreshed.source])).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["required", "optional", "fresh"] as const)(
    "delivers change-feed context from the scope revision captured by that read (%s)",
    (mode) =>
      Effect.gen(function* () {
        const otherProjectId = ProjectId.make("change-feed-other");
        const streamId = ThreadId.make("change-feed-stream");
        yield* createProject(scope.projectId);
        yield* createProject(otherProjectId);
        yield* commit([
          {
            id: EventId.make(`thread-a:${mode}`),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.created",
            payload: thread(),
          },
          {
            id: EventId.make(`thread-c:${mode}`),
            threadId: streamId,
            occurredAt: now,
            type: "thread.created",
            payload: { ...thread(streamId), projectId: otherProjectId },
          },
        ]);
        const provider: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("change-feed-provider"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerSessionId: null,
          appThreadId: scope.threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        const providerEvent = (id: string, payload: OrchestrationV2ProviderThread) =>
          commit([
            {
              id: EventId.make(id),
              threadId: streamId,
              occurredAt: now,
              type: "provider-thread.updated",
              payload,
            },
          ]);
        yield* providerEvent(`provider-attached:${mode}`, provider);
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
        const built = yield* Layer.build(
          ContextCoordinator.layer.pipe(
            Layer.provideMerge(ContextRegistry.layer),
            Layer.provide(Layer.succeed(ContextDeliveryStore.ContextDeliveryStore, deliveries)),
            Layer.provide(
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(scope.environmentId),
              }),
            ),
          ),
        );
        const registry = Context.get(built, ContextRegistry.ContextRegistry);
        const coordinator = Context.get(built, ContextCoordinator.ContextCoordinator);
        const marker = "Evidence from the change feed.";
        const independent = "Independent contribution.";
        let citation = "";
        let callbacks = 0;
        const reached = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const lifetime = yield* Effect.scope;
        const declaration = (
          localId: string,
          order: number,
          policy: FeatureContextDeclaration["policy"],
        ): FeatureContextDeclaration => ({
          localId,
          version: 1,
          order,
          policy,
          maxTokens: 4_096,
          phases: ["start"],
        });
        const release = (pluginId: string, context: FeatureContextDeclaration) => ({
          format: 6 as const,
          pluginId,
          releaseId: "context-v1",
          hostApiVersion: "1" as const,
          effectVersion: "4.1.6",
          reactVersion: "19.2.4",
          operations: [],
          contributions: [],
          contexts: [context] satisfies [FeatureContextDeclaration],
          artifacts: {
            node: {
              entry: "https://plugins.example.test/context/mf-manifest.json",
              expose: "./context",
            },
          },
        });
        const invocation = {
          scope,
          readDomainSnapshot: () => Effect.die("This fixture has no domain reads."),
          readDeliveries: Effect.succeed([]),
          readNativeSession: Effect.succeed({
            id: "native-session:change-feed",
            continuityEpoch: 0,
            retention: "unknown" as const,
          }),
          queryDeliveries: () =>
            Effect.succeed({
              items: [],
              watermark: 0,
              nextCursor: null,
              coverage: "complete" as const,
            }),
          readDeliveryObservations: () =>
            Effect.succeed({ items: [], watermark: 0, cursor: "", hasMore: false }),
        };
        const firstId = "example/changes";
        const secondId = "example/later";
        const firstDeclaration = declaration(
          "source",
          0,
          mode === "optional" ? "optional" : "required",
        );
        const secondDeclaration = declaration("later", 1, "required");
        yield* registry.configure({
          format: 1,
          plugins: [
            { enabled: true, release: release(firstId, firstDeclaration) },
            { enabled: true, release: release(secondId, secondDeclaration) },
          ],
        });
        const first = yield* Scope.fork(lifetime);
        yield* registry
          .register({
            pluginId: firstId,
            releaseId: "context-v1",
            generation: firstId,
            evidenceVersion: "3",
            evidence: (bound, isCurrent) => host.bind({ scope: bound, version: "3", isCurrent }),
            declaration: firstDeclaration,
            implementation: {
              declaration: firstDeclaration,
              collect: () =>
                Effect.gen(function* () {
                  const evidence = yield* FeatureEvidence;
                  const page = yield* evidence.readChanges({ afterSequence: 0, limit: 100 });
                  expect(page.completeness).toBe("complete");
                  expect(
                    page.items.some((item) => item.eventType === "execution-evidence.invalidated"),
                  ).toBe(true);
                  citation = String(page.throughSequence);
                  return [
                    {
                      localId: "source",
                      sourceId: "fixture-citation",
                      sourceRevision: citation,
                      text: marker,
                    },
                  ];
                }),
              revalidate: () => Effect.succeed(true),
            },
            invocation: () => invocation,
            isCurrent: () => true,
          })
          .pipe(Scope.provide(first));
        const second = yield* Scope.fork(lifetime);
        yield* registry
          .register({
            pluginId: secondId,
            releaseId: "context-v1",
            generation: secondId,
            declaration: secondDeclaration,
            implementation: {
              declaration: secondDeclaration,
              collect: () =>
                Effect.succeed([
                  {
                    localId: "independent",
                    sourceId: "independent",
                    sourceRevision: "1",
                    text: independent,
                  },
                ]),
              revalidate: () =>
                Effect.suspend(() => {
                  callbacks += 1;
                  if (callbacks !== 2) return Effect.succeed(true);
                  return Deferred.succeed(reached, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.as(true),
                  );
                }),
            },
            invocation: () => invocation,
            isCurrent: () => true,
          })
          .pipe(Scope.provide(second));
        yield* registry.finish;
        const sent: string[] = [];
        const result = yield* coordinator
          .deliver(
            {
              turn: {
                projectId: scope.projectId,
                threadId: scope.threadId,
                runId: RunId.make(`run:${mode}`),
                attemptId: RunAttemptId.make(`attempt:${mode}`),
                messageId: MessageId.make(`message:${mode}`),
                providerThreadId: provider.id,
                phase: "start",
                text: "Use the admitted evidence.",
              },
              budgetBytes: 65_536,
              isCurrent: Effect.succeed(true),
            },
            (value) =>
              Effect.sync(() => {
                sent.push(value);
              }),
            () => "uncertain",
          )
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(reached).pipe(Effect.timeout("5 seconds"));
        if (mode === "fresh") {
          yield* commit([
            {
              id: EventId.make(`unrelated:${mode}`),
              threadId: streamId,
              occurredAt: now,
              type: "message.updated",
              payload: message(`unrelated:${mode}`, "Unrelated fixture traffic.", streamId),
            },
          ]);
        } else {
          yield* providerEvent(`provider-advanced:${mode}`, { ...provider, lastRunOrdinal: 2 });
        }
        yield* Deferred.succeed(resume, undefined);
        const outcome = yield* Fiber.join(result);
        const pinned = yield* host
          .bind({ scope, version: "3", isCurrent: Effect.succeed(true) })
          .readChanges({ afterSequence: 0, throughSequence: Number(citation), limit: 100 });
        expect(pinned.throughSequence).toBe(Number(citation));
        expect(pinned.items.every((item) => item.sequence <= Number(citation))).toBe(true);
        const receipts = yield* deliveries.read(scope);
        const accepted = receipts.find((receipt) => receipt.status === "accepted");
        if (mode === "required") {
          expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({ reason: "stale" });
          expect(sent).toEqual([]);
          expect(receipts.some((receipt) => receipt.status === "unsent")).toBe(true);
          expect(accepted).toBeUndefined();
          return;
        }
        expect(Result.isSuccess(outcome)).toBe(true);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain(independent);
        expect(sent[0]?.includes(marker)).toBe(mode === "fresh");
        const changeFeed = accepted?.plan.find((entry) => entry.pluginId === firstId);
        expect(
          changeFeed?.items.map(({ sourceId, sourceRevision }) => [sourceId, sourceRevision]),
        ).toEqual(mode === "fresh" ? [["fixture-citation", citation]] : undefined);
        expect(accepted?.plan.some((entry) => entry.pluginId === secondId)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

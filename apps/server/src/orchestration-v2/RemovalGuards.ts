import { ProjectId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/** A thread would join, or start using, something whose removal has already begun. */
export class RemovedTargetError extends Schema.TaggedError<RemovedTargetError>()(
  "RemovedTargetError",
  { threadId: ThreadId, target: Schema.Literals(["project", "thread", "fork-source", "file"]) },
) {
  override get message(): string {
    const reason = {
      project: "Its project was deleted.",
      thread: "It was deleted.",
      "fork-source": "The thread it forks was deleted.",
      file: "An attached file was removed.",
    }[this.target];
    return `Thread ${this.threadId} was not changed. ${reason}`;
  }
}

/** A thread joined the project after its threads were listed for deletion. */
export class ProjectStillUsedError extends Schema.TaggedError<ProjectStillUsedError>()(
  "ProjectStillUsedError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} still has a thread.`;
  }
}

const isProjectStillUsedError = Schema.is(ProjectStillUsedError);
export function causedByProjectStillUsed(error: unknown): boolean {
  if (isProjectStillUsedError(error)) return true;
  return error instanceof Error && error.cause !== undefined
    ? causedByProjectStillUsed(error.cause)
    : false;
}

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** A new event type does not compile until it is sorted here. */
function filesUsedBy(event: OrchestrationV2DomainEvent): ReadonlyArray<string> {
  switch (event.type) {
    case "message.updated":
      return event.payload.attachments.map(({ id }) => id);
    case "turn-item.updated": {
      const item = event.payload;
      const answered =
        item.type === "user_input_request"
          ? Object.values(item.questionAnswer?.attachmentsByQuestionId ?? {}).flat()
          : [];
      const sent = "attachments" in item ? (item.attachments ?? []) : [];
      return [...answered, ...sent].map(({ id }) => id);
    }
    case "thread.guest-share-updated":
      return (event.payload.guestShare?.messages ?? []).flatMap((message) =>
        message.status === "pending" ? (message.attachments ?? []).map(({ id }) => id) : [],
      );
    case "thread.policy-summary-bound":
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.pinned":
    case "thread.auto-settle-set":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.marked-unread":
    case "thread.metadata-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "thread.pull-request-link-updated":
    case "thread.visit-recorded":
    case "run.created":
    case "run.policy-released":
    case "run.updated":
    case "run.background-work-cancelled":
    case "run.output-submitted":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "node.updated":
    case "subagent.updated":
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
    case "provider-thread.updated":
    case "provider-turn.updated":
    case "runtime-request.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return [];
  }
}

/** Run inside the transaction that stores the new use. A deleted thread keeps what it had. */
export const refuseRemovedFiles = Effect.fn("RemovalGuards.refuseRemovedFiles")(function* (
  threadId: ThreadId,
  attachmentIds: ReadonlyArray<string>,
) {
  if (attachmentIds.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const removed = yield* sql`
    SELECT 1 FROM orchestration_v2_attachment_removals
    WHERE attachment_id IN (SELECT value FROM json_each(${encodeIds(attachmentIds)}))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL)
    LIMIT 1`;
  if (removed.length > 0) return yield* new RemovedTargetError({ threadId, target: "file" });
});

/**
 * Every stored thread event passes here, in its own transaction and before it is projected.
 * Commands check earlier too, but a deletion can commit between that check and this write.
 *
 * `read` holds threads this transaction has already read. An event that leaves one of them live in
 * its project enters nothing and brings nothing back, so it needs no lookup.
 */
export const refuseRemovedTargets = Effect.fnUntraced(function* <E, R>(
  storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  isRunShownByLiveFork: (threadId: ThreadId, runId: RunId) => Effect.Effect<boolean, E, R>,
  read: ReadonlyArray<Pick<OrchestrationV2AppThread, "id" | "projectId" | "deletedAt">> = [],
) {
  const sql = yield* SqlClient.SqlClient;
  for (const { event } of storedEvents) {
    yield* refuseRemovedFiles(event.threadId, filesUsedBy(event));
    if (!("projectId" in event.payload) || !("deletedAt" in event.payload)) continue;
    const thread = event.payload;
    if (thread.deletedAt !== null) continue;
    const created = event.type === "thread.created";
    const stays = read.some(
      ({ id, projectId, deletedAt }) =>
        id === thread.id && projectId === thread.projectId && deletedAt === null,
    );
    if (stays && !created) continue;
    const forkedFrom = created && thread.forkedFrom?.type === "run" ? thread.forkedFrom : null;
    const [state] = yield* sql<{
      project: number;
      stays: number | null;
      thread: number | null;
      source: number | null;
    }>`
      SELECT
        EXISTS (SELECT 1 FROM projection_projects
          WHERE project_id = ${thread.projectId} AND deleted_at IS NOT NULL) AS project,
        (SELECT deleted_at IS NULL AND project_id = ${thread.projectId}
          FROM orchestration_v2_projection_threads WHERE thread_id = ${thread.id}) AS stays,
        (SELECT deleted_at IS NOT NULL
          FROM orchestration_v2_projection_threads WHERE thread_id = ${thread.id}) AS thread,
        (SELECT deleted_at IS NOT NULL
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${forkedFrom?.threadId ?? null}) AS source`;
    // A thread that is already live in a deleted project can still be changed.
    if (state!.project === 1 && state!.stays !== 1)
      return yield* new RemovedTargetError({ threadId: thread.id, target: "project" });
    // Built from a read before the deletion, it would bring the thread back without its content.
    if (state!.thread === 1 && !created)
      return yield* new RemovedTargetError({ threadId: thread.id, target: "thread" });
    // A live fork keeps the deleted source's history through the runs it shows.
    if (
      state!.source === 1 &&
      forkedFrom !== null &&
      !(yield* isRunShownByLiveFork(forkedFrom.threadId, forkedFrom.runId))
    )
      return yield* new RemovedTargetError({ threadId: thread.id, target: "fork-source" });
  }
});

/** Run inside the transaction that deletes the project. */
export const refuseWhileProjectHasThreads = Effect.fnUntraced(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const live = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_threads
    WHERE project_id = ${projectId} AND deleted_at IS NULL LIMIT 1`;
  if (live.length > 0) return yield* new ProjectStillUsedError({ projectId });
});

/**
 * Decides which files can go and claims them in one transaction, so nothing can start using one
 * in between. Returns the claimed files; a retry gets the same ones back.
 *
 * `lastShownRun` gives the last run of a deleted thread that a live fork still shows. Whatever is
 * unclear, such as a message without a known thread, counts as use.
 */
const claimGroup = Effect.fnUntraced(function* <E, R>(
  attachmentIds: ReadonlyArray<string>,
  lastShownRun: (threadId: ThreadId) => Effect.Effect<number | null, E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const files = sql`json_each(${encodeIds(attachmentIds)}) AS file`;
      const runOrdinal = (runId: Statement.Fragment) =>
        sql`COALESCE((SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = ${runId}), -1)`;
      const uses = yield* sql<{
        id: string;
        thread_id: ThreadId;
        /** Null for a use that forks never show. */
        ordinal: number | null;
        known: number;
        deleted: number;
      }>`
        SELECT used.id, used.thread_id, used.ordinal, thread.thread_id IS NOT NULL AS known,
          thread.deleted_at IS NOT NULL AS deleted
        FROM (
          SELECT file.value AS id, message.thread_id,
            ${runOrdinal(sql`message.run_id`)} AS ordinal
          FROM orchestration_v2_projection_messages AS message
            INDEXED BY orchestration_v2_projection_messages_files_idx
          CROSS JOIN ${files} ON instr(CASE WHEN json_valid(message.payload_json)
            THEN message.payload_json -> '$.attachments' ELSE message.payload_json END, file.value) > 0
          WHERE CASE WHEN json_valid(message.payload_json)
            THEN json_array_length(message.payload_json, '$.attachments') ELSE 1 END > 0
          UNION ALL
          SELECT file.value, item.thread_id, ${runOrdinal(sql`item.run_id`)}
          FROM orchestration_v2_projection_threads AS owner
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            ON item.thread_id = owner.thread_id AND item.type = 'user_input_request'
          CROSS JOIN ${files} ON instr(item.payload_json, file.value) > 0
          UNION ALL
          SELECT file.value, owner.thread_id, NULL
          FROM orchestration_v2_projection_threads AS owner
          CROSS JOIN json_each(CASE WHEN json_valid(owner.payload_json) THEN owner.payload_json ELSE '{}' END,
              '$.guestShare.messages') AS message
          CROSS JOIN ${files} ON instr(message.value, file.value) > 0
          WHERE owner.deleted_at IS NULL AND instr(owner.payload_json, '"guestShare":{') > 0
            AND json_extract(message.value, '$.status') = 'pending'
          UNION ALL
          SELECT file.value, approval.thread_id, NULL
          FROM plugin_thread_policy_approvals AS approval
          CROSS JOIN ${files} ON instr(approval.record_json, file.value) > 0
          -- Every card but an approved one offers to put its message back.
          WHERE approval.status <> 'approved'
          UNION ALL
          -- History from before orchestration v2 that is not copied over yet.
          SELECT file.value, message.thread_id, -1
          FROM orchestration_v2_legacy_imports AS import
          JOIN projection_thread_messages AS message ON message.thread_id = import.thread_id
          CROSS JOIN ${files} ON instr(message.attachments_json, file.value) > 0
          WHERE import.transcript_imported_at IS NULL
        ) AS used
        LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = used.thread_id`;
      const inUse = new Set<string>();
      const shown = new Map<ThreadId, number | null>();
      for (const use of uses) {
        if (use.known === 1 && use.deleted === 1) {
          if (use.ordinal === null) continue;
          let last = shown.get(use.thread_id);
          if (last === undefined) {
            last = yield* lastShownRun(use.thread_id);
            shown.set(use.thread_id, last);
          }
          if (last === null || use.ordinal > last) continue;
        }
        inUse.add(use.id);
      }
      const unused = attachmentIds.filter((id) => !inUse.has(id));
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO orchestration_v2_attachment_removals (attachment_id, claimed_at)
        SELECT value, ${now} FROM json_each(${encodeIds(unused)}) WHERE true
        ON CONFLICT DO NOTHING`;
      return unused;
    }),
  );
});

// Each file is decided on its own, so a group only bounds how long one transaction lasts.
const CLAIM_GROUP_SIZE = 10;

export const claimUnusedFiles = Effect.fn("RemovalGuards.claimUnusedFiles")(function* <E, R>(
  attachmentIds: ReadonlyArray<string>,
  lastShownRun: (threadId: ThreadId) => Effect.Effect<number | null, E, R>,
) {
  const claimed: Array<string> = [];
  for (let start = 0; start < attachmentIds.length; start += CLAIM_GROUP_SIZE) {
    const group = attachmentIds.slice(start, start + CLAIM_GROUP_SIZE);
    claimed.push(...(yield* claimGroup(group, lastShownRun)));
  }
  return claimed;
});

/** Whether a file's id was claimed for removal, or a cleanup that names it has yet to decide. */
export const fileRemovalState = Effect.fn("RemovalGuards.fileRemovalState")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const [state] = yield* sql<{ claimed: number; queued: number }>`SELECT
    EXISTS (SELECT 1 FROM orchestration_v2_attachment_removals
      WHERE attachment_id = ${id}) AS claimed,
    EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'attachment.cleanup' AND status IN ('pending', 'running')
        AND instr(payload_json, ${id}) > 0) AS queued`;
  return state!.claimed === 1 ? "claimed" : state!.queued === 1 ? "queued" : "free";
});

/**
 * The first candidate id that is not claimed or queued for removal, and the claimed ones before it.
 * An upload repeated while nothing else changed gets the same id, and one that was removed since
 * gets a new one.
 */
export const firstUsableFileId = Effect.fn("RemovalGuards.firstUsableFileId")(function* (
  candidate: (attempt: number) => string | null,
) {
  const claimed: Array<string> = [];
  for (let attempt = 0; ; attempt += 1) {
    const id = candidate(attempt);
    if (id === null) return { id, claimed };
    const state = yield* fileRemovalState(id);
    if (state === "free") return { id, claimed };
    if (state === "claimed") claimed.push(id);
  }
});

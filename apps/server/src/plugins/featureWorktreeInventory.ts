import { ThreadId, type ProjectId } from "@t3tools/contracts";
import {
  FeatureProjectWorkerError,
  FeatureProjectWorktreeQuery,
} from "@t3tools/plugin-api/feature-project-workers";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export interface WorktreeRow {
  readonly threadId: ThreadId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly checkoutUnavailable?: true;
  readonly archived: boolean;
}

const decodeQuery = Schema.decodeUnknownEffect(FeatureProjectWorktreeQuery);
const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      worktreePath: Schema.NullOr(Schema.String),
      branch: Schema.NullOr(Schema.String),
      archived: Schema.Number,
    }),
  ),
);

/** Reads the current projection on every page, so a resumed worker sees edits and pruning it missed. */
export const readProjectWorktrees = Effect.fn("readProjectWorktrees")(function* (
  projectId: ProjectId,
  input: FeatureProjectWorktreeQuery,
  visible?: (path: string | null) => Effect.Effect<boolean>,
) {
  const query = yield* decodeQuery(input).pipe(
    Effect.tapError((error) => Effect.logDebug("Invalid project worktree query", { error })),
    Effect.mapError(() => new FeatureProjectWorkerError({ reason: "invalid-input" })),
  );
  const limit = query.limit ?? 32;
  const sql = yield* SqlClient.SqlClient;
  // A payload that is not JSON, or holds a non-string path or branch, reports that field as null:
  // one corrupt thread must not hide the project's other checkouts from the worker.
  const read = (after: string) =>
    sql`
    SELECT
      thread_id AS "threadId",
      CASE WHEN json_valid(payload_json) THEN
        CASE WHEN json_type(payload_json, '$.worktreePath') = 'text'
          THEN json_extract(payload_json, '$.worktreePath') END
      END AS "worktreePath",
      CASE WHEN json_valid(payload_json) THEN
        CASE WHEN json_type(payload_json, '$.branch') = 'text'
          THEN json_extract(payload_json, '$.branch') END
      END AS branch,
      archived_at IS NOT NULL AS archived
    FROM orchestration_v2_projection_threads
    WHERE project_id = ${projectId}
      AND deleted_at IS NULL
      AND thread_id > ${after}
    ORDER BY thread_id
    LIMIT ${limit + 1}
  `.pipe(
      Effect.flatMap(decodeRows),
      NodeSqliteClient.readOnly,
      Effect.tapError((error) =>
        Effect.logWarning("Project worktree inventory read failed", { error }),
      ),
      Effect.mapError(() => new FeatureProjectWorkerError({ reason: "storage" })),
    );
  const batch = yield* read(query.afterThreadId ?? "");
  const rows: WorktreeRow[] = [];
  for (const row of batch.slice(0, limit)) {
    const archived = row.archived !== 0;
    if (visible && !(yield* visible(row.worktreePath))) {
      rows.push({
        threadId: row.threadId,
        archived,
        worktreePath: null,
        branch: null,
        checkoutUnavailable: true,
      });
    } else rows.push({ ...row, archived });
  }
  const nextThreadId = batch.length > limit ? rows.at(-1)?.threadId : undefined;
  return nextThreadId === undefined
    ? { rows, complete: true }
    : { rows, complete: false, nextThreadId };
});

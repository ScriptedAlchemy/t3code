import {
  OrchestrationV2ContextHandoffJson,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { purgeDeletedProjects } from "../plugins/ProjectPluginData.ts";
import { isMissingIndexEntry } from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { compactProviderHandoffSummary } from "./providerHandoffSummary.ts";
import { expiredOutputMark, makeStepRetention, shownThreads } from "./StepRetention.ts";

const { EVENT_LOG_PRUNE_MARK, EVENT_LOG_PRUNED_THROUGH, LEGACY_THREAD_PROJECT_PRUNED_THROUGH } =
  OrchestrationEventStore;

export class ProjectionMaintenanceError extends Schema.TaggedError<ProjectionMaintenanceError>()(
  "ProjectionMaintenanceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectionMaintenanceV2Shape {
  /**
   * Deletes events the projections already cover once they are older than the retained history,
   * then purges any deleted thread that still holds conversation content and any deleted project
   * that still holds plugin data.
   */
  readonly pruneEventStore: (
    betweenPages?: Effect.Effect<void>,
    options?: { readonly offline?: boolean },
  ) => Effect.Effect<
    {
      readonly deletedEventCount: number;
      readonly deletedReceiptCount: number;
      readonly purgedRowCount: number;
      readonly reclaimableBytes: number;
    },
    ProjectionMaintenanceError
  >;
  /**
   * Removes a deleted thread's conversation, and that of deleted run-fork sources it alone kept.
   * Returns the number of rows removed.
   */
  readonly purgeDeletedThread: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionMaintenanceError>;
  /** Removes what plugins stored for a deleted project. Returns the number of rows changed. */
  readonly purgeProjectPluginData: (
    projectId: ProjectId,
  ) => Effect.Effect<number, ProjectionMaintenanceError>;
  /** Deletes the steps of idle threads and the tool output from before a compaction. */
  readonly pruneSteps: (options?: { readonly betweenPages?: Effect.Effect<void> }) => Effect.Effect<
    {
      readonly deletedStepCount: number;
      readonly expiredOutputCount: number;
    },
    ProjectionMaintenanceError
  >;
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("t3/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.days(1);
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
const REFERENCE_SCAN_WINDOW = 1000;
const HEAD_SCAN_STREAMS = 500;
// Bounds how long one purge statement holds the writer: on a real database a 500-row batch of
// turn items took about 400 ms, index and count-trigger work included.
const PURGE_BATCH_SIZE = 50;
// Only the v2 migration made legacy receipts, so every later receipt has a higher rowid. This
// holds the newest legacy thread receipt a pass left, and later passes read no further.
const LEGACY_RECEIPTS_THROUGH = "legacy-receipts-through";
// Titles default to the first message, so a tombstone cannot keep the real one.
export const DELETED_THREAD_TITLE = "Deleted thread";

// Every thread_id table that holds conversation text. The thread row stays as the tombstone, and
// the metadata that storage cleanup and usage history still read (checkpoints, provider sessions,
// provider turns, run attempts, context transfers) stays with it. Storage cleanup removes the
// checkpoint rows itself, once the refs they name are gone.
export const DELETED_THREAD_CONTENT_TABLES = [
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_plans",
  "plugin_thread_policy_observations",
  "mcp_app_model_context",
  "plugin_context_deliveries",
  // A legacy thread's transcript source; deleting it means the importer has nothing to restore.
  "projection_thread_messages",
] as const;

// Left by servers that wrote conversation summaries. These tables have no rowid to batch by.
export const DELETED_THREAD_SUMMARY_TABLES = [
  "conversation_summaries",
  "conversation_summary_passes",
] as const;
const REMOVED_MEMORY_EXCERPT = "[Source unavailable: removed or changed.]";
const DELETED_THREAD_TABLES = [...DELETED_THREAD_CONTENT_TABLES, ...DELETED_THREAD_SUMMARY_TABLES];

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
  readonly updated_at: string;
};

// Every rendered transcript message starts with this, and receipts never contain a message.
const RENDERED_TRANSCRIPT_MARKER = "[Historical ";

const decodeHandoff = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJson),
);
const decodeTurnItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

export const layerFromEventStore = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;

    // Database recovery can leave blank payloads, and one malformed read fails the whole statement.
    // Only CASE guarantees that json_valid is checked first.
    const promptSequence = sql`CASE WHEN json_valid(payload_json) THEN
      CASE WHEN json_type(payload_json, '$.promptSequence') = 'integer'
        THEN json_extract(payload_json, '$.promptSequence') END
    END`;
    const isRunning = sql`(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.status') END
    ) IS 'running'`;

    const writeMetadata = (name: string, sequence: number, at: DateTime.Utc) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    // Collects anchors whose prompt later rows borrow through promptSequence.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{ readonly prompt_sequence: number }>`
          SELECT ${promptSequence} AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND ${promptSequence} IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) referenced.add(row.prompt_sequence);
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    // One row missing from an index fails the whole page, so delete such a page row by row and keep
    // that row. Repairing the index here would hold the writer for minutes on a large database.
    // Pass sequences newest first: a kept row adds the older anchor it borrows from to `referenced`.
    const deleteEvents = Effect.fnUntraced(function* (
      sequences: ReadonlyArray<number>,
      referenced: Set<number>,
    ) {
      const obsolete = sequences.filter((sequence) => !referenced.has(sequence));
      if (obsolete.length === 0) return 0;
      // The failed statement may already have changed other indexes, so each attempt rolls back.
      const remove = (batch: ReadonlyArray<number>) =>
        sql
          .withTransaction(sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(batch)}`)
          .pipe(Effect.as(batch.length));
      const removeEach = Effect.gen(function* () {
        let deleted = 0;
        for (const sequence of obsolete) {
          if (referenced.has(sequence)) continue;
          deleted += yield* remove([sequence]).pipe(
            Effect.catchIf(isMissingIndexEntry, () =>
              sql<{ readonly prompt_sequence: number | null }>`
                SELECT ${promptSequence} AS prompt_sequence
                FROM orchestration_events WHERE sequence = ${sequence}
              `.pipe(
                Effect.map(([row]) => {
                  if (row && row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                  return 0;
                }),
              ),
            ),
          );
        }
        yield* Effect.logWarning(
          "Kept history events that a damaged database index cannot delete.",
          { keptEventCount: obsolete.length - deleted },
        );
        return deleted;
      });
      return yield* remove(obsolete).pipe(Effect.catchIf(isMissingIndexEntry, () => removeEach));
    });

    // Each offline phase is one transaction, so retrying only the failed one keeps earlier counts.
    const repairIndexesOnce = <A, E, R>(phase: Effect.Effect<A, E, R>) =>
      phase.pipe(
        Effect.catchIf(isMissingIndexEntry, () =>
          sql`REINDEX orchestration_events`.pipe(Effect.andThen(phase)),
        ),
      );

    // The feed asks for a resync below the boundary, so these names are never read again.
    const pruneProgressChanges = Effect.fnUntraced(function* (
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      for (;;) {
        const removed = yield* sql`DELETE FROM orchestration_v2_progress_changes
          WHERE sequence IN (
            SELECT sequence FROM orchestration_v2_progress_changes
            WHERE sequence <= ${throughSequence} ORDER BY sequence LIMIT ${REFERENCE_SCAN_WINDOW}
          ) RETURNING 1`;
        yield* betweenPages;
        if (removed.length < REFERENCE_SCAN_WINDOW) return;
      }
    });

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      legacyProjectPrunedThrough: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = yield* readPromptReferences(throughSequence, head, betweenPages);
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      // Walks streams in descending key order, one index seek per stream landing on its head, so
      // each page stays bounded however long or many the streams are. A later page's seed row is
      // only the cursor: its NULL sequence joins no event.
      let below: { readonly kind: string; readonly stream: string } | undefined;
      while (true) {
        const start = below
          ? sql`SELECT ${below.kind}, ${below.stream}, NULL, 0`
          : sql`
              SELECT aggregate_kind, stream_id, sequence, 1 FROM (
                SELECT aggregate_kind, stream_id, sequence FROM orchestration_events
                ORDER BY aggregate_kind DESC, stream_id DESC, stream_version DESC
                LIMIT 1
              )
            `;
        const heads = yield* sql<{
          readonly aggregate_kind: string;
          readonly stream_id: string;
          readonly prompt_sequence: number | null;
        }>`
          WITH RECURSIVE heads(aggregate_kind, stream_id, sequence, n) AS (
            ${start}
            UNION ALL
            SELECT event.aggregate_kind, event.stream_id, event.sequence, heads.n + 1
            FROM heads
            JOIN orchestration_events AS event ON event.sequence = coalesce(
              (
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind = heads.aggregate_kind AND stream_id < heads.stream_id
                ORDER BY stream_id DESC, stream_version DESC
                LIMIT 1
              ),
              (
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind < heads.aggregate_kind
                ORDER BY aggregate_kind DESC, stream_id DESC, stream_version DESC
                LIMIT 1
              )
            )
            WHERE heads.n < ${HEAD_SCAN_STREAMS}
          )
          SELECT
            event.aggregate_kind,
            event.stream_id,
            CASE
              WHEN event.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
              THEN ${promptSequence}
            END AS prompt_sequence
          FROM heads
          JOIN orchestration_events AS event ON event.sequence = heads.sequence
          ORDER BY heads.n
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of heads) {
          if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
        }
        yield* betweenPages;
        const last = heads.at(-1);
        if (last === undefined || heads.length < HEAD_SCAN_STREAMS) break;
        below = { kind: last.aggregate_kind, stream: last.stream_id };
      }
      let referencesThrough = head;
      let deleted = 0;
      let cursor = throughSequence + 1;
      while (cursor > 1) {
        const rows = yield* sql<{ readonly sequence: number; readonly prunable: number }>`
          SELECT
            event.sequence,
            CASE
              WHEN event.application_event_version = 1 THEN 0
              -- The legacy importer treats a thread without thread.created as not yet imported.
              WHEN event.event_type = 'thread.created' THEN 0
              -- The first metadata update after the floor needs the owner at the floor.
              WHEN event.aggregate_kind = 'thread' AND event.event_type = 'thread.metadata-updated'
                AND event.sequence = (
                  SELECT MAX(owner.sequence) FROM orchestration_events AS owner
                    INDEXED BY idx_orchestration_events_thread_project_evidence
                  WHERE owner.aggregate_kind = 'thread' AND owner.application_event_version = 2
                    AND owner.event_type IN ('thread.created', 'thread.metadata-updated')
                    AND COALESCE(CASE WHEN json_valid(owner.payload_json) THEN json_extract(owner.payload_json, '$.id') END, owner.stream_id) = owner.stream_id
                    AND owner.stream_id = event.stream_id AND owner.sequence <= ${throughSequence}
                )
                AND (CASE WHEN json_valid(event.payload_json) THEN json_extract(event.payload_json, '$.projectId') END) IS NOT (
                  SELECT CASE WHEN first.event_type = 'thread.created'
                    AND first.sequence > ${legacyProjectPrunedThrough}
                    THEN CASE WHEN json_valid(first.payload_json) THEN json_extract(first.payload_json, '$.projectId') END END
                  FROM orchestration_events AS first INDEXED BY idx_orchestration_events_thread_project_evidence
                  WHERE first.aggregate_kind = 'thread' AND first.application_event_version = 2
                    AND first.event_type IN ('thread.created', 'thread.metadata-updated')
                    AND COALESCE(CASE WHEN json_valid(first.payload_json) THEN json_extract(first.payload_json, '$.id') END, first.stream_id) = first.stream_id
                    AND first.stream_id = event.stream_id
                  ORDER BY first.sequence LIMIT 1
                ) THEN 0
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND ${isRunning} THEN 0
              -- The newest row keeps each stream's high water, stream_version, and snapshot sequence.
              WHEN event.stream_version = (
                SELECT MAX(newer.stream_version) FROM orchestration_events AS newer
                WHERE newer.aggregate_kind = event.aggregate_kind
                  AND newer.stream_id = event.stream_id
              ) THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.sequence < ${cursor}
          -- Newest first: a row borrowing its prompt goes before the anchor it borrows from.
          ORDER BY event.sequence DESC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const candidates = rows.filter((row) => row.prunable === 1).map((row) => row.sequence);
        // Never hold a transaction or the reader lock across a yield or a rest.
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              const appended = yield* sql<{
                readonly sequence: number;
                readonly prompt_sequence: number | null;
              }>`
                SELECT
                  sequence,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                    THEN ${promptSequence}
                  END AS prompt_sequence
                FROM orchestration_events
                WHERE sequence > ${referencesThrough}
              `;
              for (const row of appended) {
                if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                referencesThrough = Math.max(referencesThrough, row.sequence);
              }
              return yield* deleteEvents(candidates, referenced);
            }),
          );
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? 1;
      }
      return deleted;
    });

    const readChanges = Effect.fnUntraced(function* () {
      const [row] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
      return row?.count ?? 0;
    });

    // Offline repair holds exclusive access, so set-based deletes in one transaction skip per-page commits and correlated head lookups.
    const pruneEventsOffline = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      legacyProjectPrunedThrough: number,
    ) {
      if (throughSequence <= 0) return 0;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE IF NOT EXISTS _prune_stream_heads (sequence INTEGER PRIMARY KEY)`;
            yield* sql`DELETE FROM _prune_stream_heads`;
            yield* sql`
              INSERT OR IGNORE INTO _prune_stream_heads (sequence)
              SELECT MAX(sequence) FROM orchestration_events
              GROUP BY aggregate_kind, stream_id
            `;
            yield* sql`CREATE TEMP TABLE IF NOT EXISTS _prune_keep_sequences (sequence INTEGER PRIMARY KEY)`;
            yield* sql`DELETE FROM _prune_keep_sequences`;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT sequence FROM _prune_stream_heads
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT owner.sequence
              FROM (
                SELECT MIN(sequence) AS first_sequence, MAX(sequence) AS owner_sequence
                FROM orchestration_events
                WHERE aggregate_kind = 'thread' AND application_event_version = 2
                  AND event_type IN ('thread.created', 'thread.metadata-updated')
                  AND COALESCE(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.id') END, stream_id) = stream_id
                  AND sequence <= ${throughSequence}
                GROUP BY stream_id
              ) AS bounds
              JOIN orchestration_events AS first ON first.sequence = bounds.first_sequence
              JOIN orchestration_events AS owner ON owner.sequence = bounds.owner_sequence
              WHERE owner.event_type = 'thread.metadata-updated'
                AND (CASE WHEN json_valid(owner.payload_json) THEN json_extract(owner.payload_json, '$.projectId') END) IS NOT (
                  CASE WHEN first.event_type = 'thread.created'
                    AND first.sequence > ${legacyProjectPrunedThrough}
                    THEN CASE WHEN json_valid(first.payload_json) THEN json_extract(first.payload_json, '$.projectId') END END
                )
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT ${promptSequence}
              FROM _prune_stream_heads AS heads
              JOIN orchestration_events AS event ON event.sequence = heads.sequence
              WHERE heads.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
                AND ${promptSequence} IS NOT NULL
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT ${promptSequence}
              FROM orchestration_events
              WHERE sequence > ${throughSequence}
                AND sequence <= ${head}
                AND event_type IN ('subagent.updated', 'turn-item.updated')
                AND ${promptSequence} IS NOT NULL
            `;
            yield* sql`
              DELETE FROM orchestration_events
              WHERE sequence <= ${throughSequence}
                AND application_event_version <> 1
                AND event_type <> 'thread.created'
                AND NOT (
                  event_type = 'run.updated'
                  AND ${isRunning}
                )
                AND NOT EXISTS (
                  SELECT 1 FROM _prune_keep_sequences AS keep
                  WHERE keep.sequence = orchestration_events.sequence
                )
            `;
            return yield* readChanges();
          }),
        )
        .pipe(
          Effect.ensuring(
            sql`DROP TABLE IF EXISTS _prune_keep_sequences`.pipe(
              Effect.andThen(sql`DROP TABLE IF EXISTS _prune_stream_heads`),
              Effect.ignore,
            ),
          ),
        );
    });

    // Imported legacy threads are served from v2 rows; their v1 events and receipts have no reader.
    const pruneImportedLegacyHistory = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
      betweenPages: Effect.Effect<void>,
    ) {
      let deletedEventCount = 0;
      let deletedReceiptCount = 0;
      let legacyReceiptsThrough = 0;
      for (let cursor = 0; ;) {
        const rows = yield* sql<{ readonly sequence: number; readonly imported: number }>`
          SELECT
            event.sequence,
            event.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = event.stream_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_events AS event
            INDEXED BY idx_orchestration_events_application_sequence
          WHERE event.application_event_version = 1
            AND event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.sequence);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          deletedEventCount += yield* deleteEvents(obsolete, new Set());
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? cursor;
      }
      for (let cursor = 0; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly command_id: string;
          readonly imported: number;
        }>`
          SELECT
            receipt.rowid AS row_id,
            receipt.command_id,
            EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = receipt.aggregate_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_command_receipts AS receipt
          WHERE receipt.command_type = 'legacy'
            AND receipt.aggregate_kind = 'thread'
            AND receipt.rowid > ${cursor}
            AND receipt.rowid <= ${throughReceiptRowId}
          ORDER BY receipt.rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.command_id);
        for (const row of rows) {
          if (row.imported === 0) legacyReceiptsThrough = row.row_id;
        }
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id IN ${sql.in(obsolete)}`;
          deletedReceiptCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.row_id ?? cursor;
      }
      return { deletedEventCount, deletedReceiptCount, legacyReceiptsThrough };
    });

    // Older provider handoffs stored the rendered transcript beside the history it repeats. This
    // walks projections, not events: pruning removes the events long before the rows stop mattering.
    const rewriteHandoffSummaries = Effect.fnUntraced(function* (
      betweenPages: Effect.Effect<void>,
    ) {
      for (let cursor = ""; ;) {
        const rows = yield* sql<{
          readonly id: string;
          readonly stale_payload_json: string | null;
        }>`
          SELECT
            handoff.context_handoff_id AS id,
            CASE
              WHEN handoff.strategy IN ('delta_since_target_last_seen', 'full_thread_summary')
                AND (
                  instr(CASE WHEN json_valid(handoff.payload_json) THEN json_extract(handoff.payload_json, '$.summaryText') END, ${RENDERED_TRANSCRIPT_MARKER}) > 0
                  OR EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.run_id = handoff.target_run_id
                      AND item.type = 'handoff'
                      AND instr(CASE WHEN json_valid(item.payload_json) THEN json_extract(item.payload_json, '$.summary') END, ${RENDERED_TRANSCRIPT_MARKER}) > 0
                  )
                )
              THEN handoff.payload_json
            END AS stale_payload_json
          FROM orchestration_v2_projection_context_handoffs AS handoff
          WHERE handoff.context_handoff_id > ${cursor}
          ORDER BY handoff.context_handoff_id ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const sources = rows.flatMap((row) => {
          if (row.stale_payload_json === null) return [];
          const handoff = decodeHandoff(row.stale_payload_json);
          return Option.isSome(handoff)
            ? [{ handoff: handoff.value, payloadJson: row.stale_payload_json }]
            : [];
        });
        const itemRows =
          sources.length === 0
            ? []
            : yield* sql<{ readonly payload_json: string }>`
                SELECT payload_json FROM orchestration_v2_projection_turn_items
                WHERE run_id IN ${sql.in(sources.map(({ handoff }) => handoff.targetRunId))}
                  AND type = 'handoff'
                  AND instr(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.summary') END, ${RENDERED_TRANSCRIPT_MARKER}) > 0
              `.pipe(NodeSqliteClient.readOnly);
        const handoffRewrites = sources.flatMap(({ handoff, payloadJson }) => {
          const receipt = compactProviderHandoffSummary(handoff, handoff.summaryText);
          return receipt === null ? [] : [{ id: handoff.id, payloadJson, receipt }];
        });
        const itemRewrites = itemRows.flatMap(({ payload_json: payloadJson }) => {
          const decoded = decodeTurnItem(payloadJson);
          if (Option.isNone(decoded)) return [];
          const item = decoded.value;
          if (item.type !== "handoff" || item.summary === undefined) return [];
          const source = sources.find(({ handoff }) => handoff.id === item.contextHandoffId);
          if (
            source === undefined ||
            source.handoff.threadId !== item.threadId ||
            source.handoff.strategy !== item.strategy ||
            source.handoff.toProviderThreadId !== item.toProviderThreadId
          ) {
            return [];
          }
          const receipt = compactProviderHandoffSummary(source.handoff, item.summary);
          return receipt === null
            ? []
            : [
                {
                  id: item.id,
                  payloadJson,
                  receipt,
                  handoffId: source.handoff.id,
                  handoffPayloadJson: source.payloadJson,
                },
              ];
        });
        yield* Effect.yieldNow;
        if (handoffRewrites.length > 0 || itemRewrites.length > 0) {
          // Matching the whole payload leaves a row alone if a turn changed it after the read.
          yield* sql.withTransaction(
            Effect.gen(function* () {
              for (const rewrite of itemRewrites) {
                yield* sql`
                  UPDATE orchestration_v2_projection_turn_items
                  SET payload_json = json_set(payload_json, '$.summary', ${rewrite.receipt})
                  WHERE turn_item_id = ${rewrite.id}
                    AND payload_json = ${rewrite.payloadJson}
                    AND EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_context_handoffs
                      WHERE context_handoff_id = ${rewrite.handoffId}
                        AND payload_json = ${rewrite.handoffPayloadJson}
                    )
                `;
              }
              for (const rewrite of handoffRewrites) {
                yield* sql`
                  UPDATE orchestration_v2_projection_context_handoffs
                  SET payload_json = json_set(payload_json, '$.summaryText', ${rewrite.receipt})
                  WHERE context_handoff_id = ${rewrite.id}
                    AND payload_json = ${rewrite.payloadJson}
                `;
              }
            }),
          );
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.id ?? cursor;
      }
    });
    const pruneImportedLegacyHistoryOffline = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM orchestration_events
            WHERE application_event_version = 1
              AND sequence <= ${throughSequence}
              AND aggregate_kind = 'thread'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = orchestration_events.stream_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          const deletedEventCount = yield* readChanges();
          if (throughReceiptRowId <= 0) {
            return { deletedEventCount, deletedReceiptCount: 0, legacyReceiptsThrough: 0 };
          }
          yield* sql`
            DELETE FROM orchestration_command_receipts
            WHERE rowid <= ${throughReceiptRowId}
              AND command_type = 'legacy'
              AND aggregate_kind = 'thread'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = orchestration_command_receipts.aggregate_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          const deletedReceiptCount = yield* readChanges();
          const [remaining] = yield* sql<{ readonly row_id: number }>`
            SELECT COALESCE(MAX(receipt.rowid), 0) AS row_id
            FROM orchestration_command_receipts AS receipt
            WHERE receipt.rowid <= ${throughReceiptRowId}
              AND receipt.command_type = 'legacy'
              AND receipt.aggregate_kind = 'thread'
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = receipt.aggregate_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          return {
            deletedEventCount,
            deletedReceiptCount,
            legacyReceiptsThrough: remaining?.row_id ?? 0,
          };
        }),
      );
    });

    // A run fork shows its source's history without copying it, through any chain of forks, and a
    // pending merge-back still reads its source. Such a deleted thread keeps its content until
    // every live thread that shows it is deleted too.
    const purgeableThreads = (
      deletedThreadId: ThreadId | undefined,
      contentTables: ReadonlyArray<string> = DELETED_THREAD_TABLES,
    ) =>
      sql<{
        readonly thread_id: ThreadId;
      }>`
      WITH RECURSIVE ${shownThreads(sql)},
      candidate(thread_id) AS (${
        deletedThreadId === undefined
          ? sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL`
          : // Deleting a fork can release the deleted sources it was the last to show.
            sql`
              SELECT ${deletedThreadId}
              UNION
              SELECT CASE WHEN json_valid(fork.payload_json)
                THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
              FROM candidate
              JOIN orchestration_v2_projection_threads AS fork
                ON fork.thread_id = candidate.thread_id
              WHERE (CASE WHEN json_valid(fork.payload_json)
                THEN json_extract(fork.payload_json, '$.forkedFrom.type') END) = 'run'
            `
      })
      SELECT thread.thread_id
      FROM candidate
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = candidate.thread_id
      WHERE thread.deleted_at IS NOT NULL
        -- A damaged thread row has no valid tombstone to leave, so its thread stays as it is.
        AND json_valid(thread.payload_json)
        AND thread.thread_id NOT IN (SELECT thread_id FROM shown WHERE thread_id IS NOT NULL)
        -- Earlier effects still read the thread; a later purge or sweep takes it.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id
            AND effect.status IN ('pending', 'running')
            -- Title generation has its own lane and needs nothing the purge removes.
            AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
        )
        -- A live parent settles its delegated task from this child's runs.
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = thread.thread_id
            AND task.status IN ('idle', 'pending', 'running', 'waiting')
            AND parent.deleted_at IS NULL
        )
        -- The delete's own purge always runs; the sweep only takes threads with something left.
        AND ${
          deletedThreadId !== undefined
            ? sql`1 = 1`
            : sql.or([
                sql`thread.title <> ${DELETED_THREAD_TITLE}`,
                // A thread renamed to the placeholder still has its first title in thread.created.
                sql`EXISTS (
            SELECT 1 FROM orchestration_events
              INDEXED BY idx_orchestration_events_agent_stream_sequence
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = thread.thread_id
              AND event_type IN ('thread.created', 'thread.deleted')
              AND CASE WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.title') IS NOT ${DELETED_THREAD_TITLE} END
          )`,
                sql`(CASE WHEN json_valid(thread.payload_json)
                  THEN json_type(thread.payload_json, '$.guestShare') END) IS NOT NULL`,
                // An interrupted pass leaves events the purge does not keep.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_events
                    INDEXED BY idx_orchestration_events_agent_stream_sequence
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = thread.thread_id
                    AND event_type NOT IN ('thread.created', 'thread.deleted')
                    AND NOT (
                      event_type = 'run.updated'
                      AND ${isRunning}
                    )
                )`,
                // The purge deletes settled requests and clears a failed one's error.
                sql`EXISTS (
                  SELECT 1 FROM orchestration_v2_effect_outbox AS effect
                  WHERE effect.thread_id = thread.thread_id
                    AND effect.effect_type <> 'thread-content.purge'
                    AND (
                      effect.status IN ('succeeded', 'cancelled')
                      OR (effect.status = 'failed' AND effect.last_error IS NOT NULL)
                    )
                )`,
                ...contentTables.map(
                  (table) =>
                    sql`EXISTS (SELECT 1 FROM ${sql(table)} WHERE thread_id = thread.thread_id)`,
                ),
              ])
        }
    `.pipe(NodeSqliteClient.readOnly);

    // Purging a deleted thread also drops the move that told a former project to
    // remove it. Keep only that project's highest lost sequence, never the payload.
    const recordPurgedRemovals = (threadId: ThreadId, now: string) =>
      sql<{ projectId: ProjectId; sequence: number }>`
        WITH membership AS (
          SELECT sequence, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.projectId') END AS project_id,
            LAG(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.projectId') END) OVER (ORDER BY sequence) AS previous
          FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND application_event_version = 2
            AND stream_id = ${threadId} AND event_type IN ('thread.created', 'thread.metadata-updated')
            AND COALESCE(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.id') END, stream_id) = stream_id
        )
        INSERT INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
        SELECT ${OrchestrationEventStore.PROJECT_REMOVAL_FLOOR_PREFIX} || previous,
          ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION}, MAX(sequence), ${now}
        FROM membership
        WHERE previous IS NOT NULL AND previous <> project_id
          AND EXISTS (SELECT 1 FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL AND project_id <> membership.previous)
        GROUP BY previous
        ON CONFLICT(projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence, updated_at = excluded.updated_at
        WHERE orchestration_v2_projection_metadata.last_sequence < excluded.last_sequence
        RETURNING substr(projection_name, ${OrchestrationEventStore.PROJECT_REMOVAL_FLOOR_PREFIX.length + 1}) AS "projectId",
          last_sequence AS sequence
      `.pipe(
        Effect.tap((rows) =>
          Effect.forEach(
            rows,
            (row) => sql.afterCommit(events.publishPrune(row.sequence, row.projectId)),
            { discard: true },
          ),
        ),
        Effect.uninterruptible,
      );

    const purgeThreads = Effect.fnUntraced(function* (
      deletedThreadId: ThreadId | undefined,
      betweenPages: Effect.Effect<void>,
    ) {
      const threads = yield* purgeableThreads(deletedThreadId);
      const now = DateTime.formatIso(yield* DateTime.now);
      let purged = 0;
      // Each statement commits on its own, so a huge thread never holds the writer for long.
      const drain = Effect.fnUntraced(function* (
        deleteBatch: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
      ) {
        for (;;) {
          const rows = yield* deleteBatch;
          purged += rows.length;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (rows.length < PURGE_BATCH_SIZE) return;
        }
      });
      for (const { thread_id: threadId } of threads) {
        yield* recordPurgedRemovals(threadId, now);
        // A re-import restores a deleted thread in one transaction, and each statement here
        // commits on its own, so each checks again that the thread is still deleted.
        const stillDeleted = sql`EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
        )`;
        const tombstone = sql`(
          SELECT json_remove(json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}), '$.guestShare')
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        )`;
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_remove(
            json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}),
            '$.guestShare'
          )
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = ${threadId}
            AND event_type IN ('thread.created', 'thread.deleted')
            AND json_valid(payload_json)
            AND ${stillDeleted}
        `;
        // The head row only holds the stream's position, so any other head becomes the tombstone.
        // First, so the head never borrows a prompt from an anchor already deleted below.
        yield* sql`
          UPDATE orchestration_events
          SET event_type = 'thread.deleted', payload_json = ${tombstone}, metadata_json = '{}'
          WHERE sequence = (
              SELECT MAX(sequence) FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            )
            AND event_type NOT IN ('thread.created', 'thread.deleted')
            AND NOT (
              event_type = 'run.updated' AND ${isRunning}
            )
            AND ${stillDeleted}
        `;
        for (const table of DELETED_THREAD_CONTENT_TABLES) {
          yield* drain(sql`
            DELETE FROM ${sql(table)}
            WHERE rowid IN (
              SELECT rowid FROM ${sql(table)} WHERE thread_id = ${threadId} LIMIT ${PURGE_BATCH_SIZE}
            )
              AND ${stillDeleted}
            RETURNING 1 AS purged
          `);
        }
        for (const table of DELETED_THREAD_SUMMARY_TABLES) {
          const rows = yield* sql`
            DELETE FROM ${sql(table)} WHERE thread_id = ${threadId} AND ${stillDeleted}
            RETURNING 1 AS purged
          `;
          purged += rows.length;
        }
        // Keep only what the pruner keeps for any stream: replay still delivers the deletion.
        const referenced = new Set<number>();
        for (let cursor = Number.MAX_SAFE_INTEGER; ;) {
          const page = yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{ readonly sequence: number }>`
                SELECT sequence FROM orchestration_events
                  INDEXED BY idx_orchestration_events_agent_stream_sequence
                WHERE application_event_version = 2
                  AND aggregate_kind = 'thread'
                  AND stream_id = ${threadId}
                  AND event_type NOT IN ('thread.created', 'thread.deleted')
                  AND NOT (
                    event_type = 'run.updated' AND ${isRunning}
                  )
                  AND sequence < ${cursor}
                  AND sequence < (
                    SELECT MAX(sequence) FROM orchestration_events
                    WHERE application_event_version = 2
                      AND aggregate_kind = 'thread'
                      AND stream_id = ${threadId}
                  )
                  AND ${stillDeleted}
                ORDER BY sequence DESC
                LIMIT ${PURGE_BATCH_SIZE}
              `;
              const sequences = rows.map((row) => row.sequence);
              return { sequences, deleted: yield* deleteEvents(sequences, referenced) };
            }),
          );
          purged += page.deleted;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (page.sequences.length < PURGE_BATCH_SIZE) break;
          cursor = page.sequences.at(-1) ?? 0;
        }
        // Settled requests can hold answers, feedback, and titles. A failed one stays as the
        // marker that keeps a deleted thread's worktree, so only its text goes.
        yield* sql`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND status IN ('succeeded', 'cancelled')
            AND ${stillDeleted}
        `;
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET payload_json = CASE
            WHEN NOT json_valid(payload_json) THEN '{}'
            WHEN json_type(payload_json, '$.title') = 'text'
              THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
            ELSE json_remove(payload_json, '$.feedback', '$.answers')
          END,
            last_error = NULL
          WHERE thread_id = ${threadId} AND status = 'failed' AND ${stillDeleted}
        `;
        yield* sql`
          DELETE FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${expiredOutputMark(threadId)} AND ${stillDeleted}
        `;
        // Its v1 events then go with the imported-history prune, and no import refills it.
        yield* sql`
          UPDATE orchestration_v2_legacy_imports
          SET transcript_imported_at = ${now}
          WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL AND ${stillDeleted}
        `;
        // Last, because the new title is what marks the purge as done.
        yield* sql`
          UPDATE projection_threads SET title = ${DELETED_THREAD_TITLE}
          WHERE thread_id = ${threadId} AND ${stillDeleted}
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET title = ${DELETED_THREAD_TITLE}, payload_json = ${tombstone}
          WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
        `;
      }
      return purged;
    });

    const purgeThreadsOffline = Effect.fnUntraced(function* () {
      // Offline repair can open a database before the federation migrations run.
      const deliveries = yield* sql`
        SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'plugin_context_deliveries'
      `;
      const contentTables =
        deliveries.length > 0
          ? DELETED_THREAD_TABLES
          : DELETED_THREAD_TABLES.filter((table) => table !== "plugin_context_deliveries");
      const threads = yield* purgeableThreads(undefined, contentTables);
      if (threads.length === 0) return 0;
      const now = DateTime.formatIso(yield* DateTime.now);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          let purged = 0;
          for (const { thread_id: threadId } of threads) {
            yield* recordPurgedRemovals(threadId, now);
            const tombstone = sql`(
              SELECT json_remove(json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}), '$.guestShare')
              FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
            )`;
            yield* sql`
              UPDATE orchestration_events
              SET payload_json = json_remove(
                json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE}),
                '$.guestShare'
              )
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
                AND event_type IN ('thread.created', 'thread.deleted')
                AND json_valid(payload_json)
            `;
            yield* sql`
              UPDATE orchestration_events
              SET event_type = 'thread.deleted', payload_json = ${tombstone}, metadata_json = '{}'
              WHERE sequence = (
                  SELECT MAX(sequence) FROM orchestration_events
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = ${threadId}
                )
                AND event_type NOT IN ('thread.created', 'thread.deleted')
                AND NOT (
                  event_type = 'run.updated' AND ${isRunning}
                )
            `;
            for (const table of contentTables) {
              yield* sql`DELETE FROM ${sql(table)} WHERE thread_id = ${threadId}`;
              purged += yield* readChanges();
            }
            yield* sql`
              DELETE FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
                AND event_type NOT IN ('thread.created', 'thread.deleted')
                AND NOT (
                  event_type = 'run.updated' AND ${isRunning}
                )
                AND sequence < (
                  SELECT MAX(sequence) FROM orchestration_events
                  WHERE application_event_version = 2
                    AND aggregate_kind = 'thread'
                    AND stream_id = ${threadId}
                )
            `;
            purged += yield* readChanges();
            yield* sql`
              DELETE FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${threadId} AND status IN ('succeeded', 'cancelled')
            `;
            yield* sql`
              UPDATE orchestration_v2_effect_outbox
              SET payload_json = CASE
                WHEN NOT json_valid(payload_json) THEN '{}'
                WHEN json_type(payload_json, '$.title') = 'text'
                  THEN json_set(payload_json, '$.title', ${DELETED_THREAD_TITLE})
                ELSE json_remove(payload_json, '$.feedback', '$.answers')
              END,
                last_error = NULL
              WHERE thread_id = ${threadId} AND status = 'failed'
            `;
            yield* sql`
              DELETE FROM orchestration_v2_projection_metadata
              WHERE projection_name = ${expiredOutputMark(threadId)}
            `;
            yield* sql`
              UPDATE orchestration_v2_legacy_imports
              SET transcript_imported_at = ${now}
              WHERE thread_id = ${threadId} AND transcript_imported_at IS NULL
            `;
            yield* sql`
              UPDATE projection_threads SET title = ${DELETED_THREAD_TITLE}
              WHERE thread_id = ${threadId}
            `;
            yield* sql`
              UPDATE orchestration_v2_projection_threads
              SET title = ${DELETED_THREAD_TITLE}, payload_json = ${tombstone}
              WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
            `;
          }
          return purged;
        }),
      );
    });

    // Receipts of the former project memory copied text from the messages and facts they cite. The
    // facts themselves are never touched. A fork can keep a deleted thread's own content alive, but
    // these copies belong to other threads, so they go as soon as the thread is deleted.
    const blankDeletedMemoryExcerpts = Effect.fnUntraced(function* () {
      const deleted = (threadId: Statement.Fragment) => sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads AS cited
        WHERE cited.thread_id = ${threadId} AND cited.deleted_at IS NOT NULL
      )`;
      const blanked = sql`(
        json_extract(item.value, '$.text') <> ${REMOVED_MEMORY_EXCERPT}
        AND json_extract(item.value, '$.contentRemoved') IS NOT 1
        AND (
          EXISTS (
            SELECT 1 FROM projection_projects AS project
            WHERE project.project_id = project_knowledge_deliveries.project_id
              AND project.deleted_at IS NOT NULL
          )
          OR EXISTS (
            SELECT 1 FROM json_each(item.value, '$.context.selections') AS selection
            WHERE ${deleted(sql`json_extract(selection.value, '$.threadId')`)}
              OR EXISTS (
                -- The sources of the fact revision that was sent, not of its latest edit.
                SELECT 1 FROM json_each(COALESCE(
                  (
                    SELECT CASE WHEN json_valid(fact.sources_json) THEN fact.sources_json END
                    FROM project_knowledge_facts AS fact
                    WHERE fact.id = json_extract(selection.value, '$.factId')
                      AND fact.revision = json_extract(selection.value, '$.revision')
                  ),
                  (
                    SELECT CASE WHEN json_valid(history.sources_json) THEN history.sources_json END
                    FROM project_knowledge_fact_history AS history
                    WHERE history.project_id = project_knowledge_deliveries.project_id
                      AND history.fact_id = json_extract(selection.value, '$.factId')
                      AND history.revision <= json_extract(selection.value, '$.revision')
                      AND history.event IN ('baseline', 'created', 'edited')
                    ORDER BY history.sequence DESC LIMIT 1
                  )
                )) AS source
                WHERE ${deleted(sql`json_extract(source.value, '$.threadId')`)}
              )
          )
        )
      )`;
      const found = yield* sql<{ readonly attempt_id: string }>`
        SELECT attempt_id FROM project_knowledge_deliveries
        WHERE CASE WHEN json_valid(items_json) THEN
          EXISTS (SELECT 1 FROM json_each(items_json) AS item WHERE ${blanked}) END
      `.pipe(NodeSqliteClient.readOnly);
      for (let start = 0; start < found.length; start += PURGE_BATCH_SIZE) {
        const attemptIds = found
          .slice(start, start + PURGE_BATCH_SIZE)
          .map(({ attempt_id }) => attempt_id);
        yield* sql`
          UPDATE project_knowledge_deliveries
          SET items_json = (
            SELECT json_group_array(json(
              CASE WHEN ${blanked}
                THEN json_set(item.value, '$.text', ${REMOVED_MEMORY_EXCERPT})
                ELSE item.value END
            ))
            FROM json_each(items_json) AS item
          )
          WHERE ${sql.in("attempt_id", attemptIds)} AND json_valid(items_json)
        `;
        yield* Effect.yieldNow;
      }
    });

    const purgeDeletedThread: ProjectionMaintenanceV2Shape["purgeDeletedThread"] = (threadId) =>
      blankDeletedMemoryExcerpts().pipe(
        Effect.andThen(purgeThreads(threadId, Effect.void)),
        Effect.withSpan("ProjectionMaintenance.purgeDeletedThread"),
        Effect.mapError(
          (cause) => new ProjectionMaintenanceError({ operation: "purge deleted thread", cause }),
        ),
      );

    const purgePluginData = (
      projectId: ProjectId | undefined,
      betweenPages?: Effect.Effect<void>,
    ) =>
      purgeDeletedProjects(projectId, betweenPages).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    const purgeProjectPluginData: ProjectionMaintenanceV2Shape["purgeProjectPluginData"] = (
      projectId,
    ) =>
      blankDeletedMemoryExcerpts().pipe(
        Effect.andThen(purgePluginData(projectId)),
        Effect.mapError(
          (cause) =>
            new ProjectionMaintenanceError({ operation: "purge project plugin data", cause }),
        ),
      );

    // A pass prunes through the mark the previous pass left once that mark is a day old, so
    // at least RETAINED_EVENT_HISTORY of events always remains. Receipts stay for idempotency.
    const pruneEventStore = Effect.fn("ProjectionMaintenance.pruneEventStore")(
      function* (
        betweenPages: Effect.Effect<void> = Effect.void,
        options?: { readonly offline?: boolean },
      ) {
        const offline = options?.offline === true;
        const now = yield* DateTime.now;
        const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            ${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH},
            ${LEGACY_RECEIPTS_THROUGH}, ${LEGACY_THREAD_PROJECT_PRUNED_THROUGH}
          )
        `.pipe(NodeSqliteClient.readOnly);
        const read = (name: string) => metadata.find((row) => row.projection_name === name);
        const mark = read(EVENT_LOG_PRUNE_MARK);
        const prunedThrough = read(EVENT_LOG_PRUNED_THROUGH)?.last_sequence ?? 0;
        // Fixed bounds: foreground commits during the pass wait for the next one.
        const bounds = yield* sql<{ readonly sequence: number; readonly receipt_row_id: number }>`
          SELECT
            COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence,
            COALESCE((SELECT MAX(rowid) FROM orchestration_command_receipts), 0) AS receipt_row_id
        `.pipe(NodeSqliteClient.readOnly);
        const head = bounds[0]?.sequence ?? 0;

        let deletedEventCount = 0;
        const markIsDue =
          mark !== undefined &&
          DateTime.toEpochMillis(now) - Date.parse(mark.updated_at) >=
            Duration.toMillis(RETAINED_EVENT_HISTORY);
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, head), prunedThrough);
          // Freeze the legacy boundary before publishing any new prune watermark.
          const legacyProjectPrunedThrough =
            read(LEGACY_THREAD_PROJECT_PRUNED_THROUGH)?.last_sequence ??
            (yield* sql<{ readonly last_sequence: number }>`
              INSERT INTO orchestration_v2_projection_metadata
                (projection_name, schema_version, last_sequence, updated_at)
              VALUES (
                ${LEGACY_THREAD_PROJECT_PRUNED_THROUGH},
                ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
                ${prunedThrough}, ${DateTime.formatIso(now)}
              )
              ON CONFLICT(projection_name) DO UPDATE SET
                last_sequence = orchestration_v2_projection_metadata.last_sequence
              RETURNING last_sequence
            `)[0]!.last_sequence;
          if (throughSequence > prunedThrough) {
            // Advance the durable floor before deleting any history or waking replay readers.
            yield* sql<{ readonly last_sequence: number }>`
              INSERT INTO orchestration_v2_projection_metadata
                (projection_name, schema_version, last_sequence, updated_at)
              VALUES (
                ${EVENT_LOG_PRUNED_THROUGH},
                ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
                ${throughSequence}, ${DateTime.formatIso(now)}
              )
              ON CONFLICT(projection_name) DO UPDATE SET
                last_sequence = excluded.last_sequence,
                updated_at = excluded.updated_at
              WHERE orchestration_v2_projection_metadata.last_sequence < excluded.last_sequence
              RETURNING last_sequence
            `.pipe(
              Effect.tap((rows) =>
                rows.length > 0
                  ? sql.afterCommit(events.publishPrune(throughSequence))
                  : Effect.void,
              ),
              Effect.uninterruptible,
            );
          }
          yield* pruneProgressChanges(throughSequence, betweenPages);
          deletedEventCount += offline
            ? yield* repairIndexesOnce(
                pruneEventsOffline(throughSequence, head, legacyProjectPrunedThrough),
              )
            : yield* pruneEvents(throughSequence, head, legacyProjectPrunedThrough, betweenPages);
        }
        if (mark === undefined || markIsDue) yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);

        yield* blankDeletedMemoryExcerpts();
        // Catches threads deleted before purging existed, and any purge a crash interrupted.
        // It runs first so the legacy prune below takes the v1 events of threads it marks.
        const purgedThreadRows = offline
          ? yield* repairIndexesOnce(purgeThreadsOffline())
          : yield* purgeThreads(undefined, betweenPages);
        // Likewise projects deleted before their plugin data was, or whose purge gave up.
        const purgedRowCount = purgedThreadRows + (yield* purgePluginData(undefined, betweenPages));

        const receiptRowId = bounds[0]?.receipt_row_id ?? 0;
        const legacyReceiptsThrough = read(LEGACY_RECEIPTS_THROUGH)?.last_sequence;
        const throughReceiptRowId = Math.min(receiptRowId, legacyReceiptsThrough ?? receiptRowId);
        const legacy = offline
          ? yield* repairIndexesOnce(pruneImportedLegacyHistoryOffline(head, throughReceiptRowId))
          : yield* pruneImportedLegacyHistory(head, throughReceiptRowId, betweenPages);
        deletedEventCount += legacy.deletedEventCount;
        yield* rewriteHandoffSummaries(betweenPages);
        if (legacy.legacyReceiptsThrough !== legacyReceiptsThrough) {
          yield* writeMetadata(LEGACY_RECEIPTS_THROUGH, legacy.legacyReceiptsThrough, now);
        }

        const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const reclaimableBytes =
          (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);

        return {
          deletedEventCount,
          deletedReceiptCount: legacy.deletedReceiptCount,
          purgedRowCount,
          reclaimableBytes,
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    const steps = makeStepRetention(sql, events.invalidateRetainedSteps);
    const pruneSteps = Effect.fn("ProjectionMaintenance.pruneSteps")(
      function* ({
        betweenPages = Effect.void,
      }: {
        readonly betweenPages?: Effect.Effect<void>;
      } = {}) {
        const now = yield* DateTime.now;
        return {
          deletedStepCount: yield* steps.deleteIdleSteps(now, betweenPages),
          expiredOutputCount: yield* steps.expireCompactedOutput(now, betweenPages),
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune steps", cause }),
      ),
    );

    return ProjectionMaintenanceV2.of({
      pruneEventStore,
      purgeDeletedThread,
      purgeProjectPluginData,
      pruneSteps,
    });
  }),
);

export const layer = layerFromEventStore.pipe(Layer.provide(OrchestrationEventStore.layer));

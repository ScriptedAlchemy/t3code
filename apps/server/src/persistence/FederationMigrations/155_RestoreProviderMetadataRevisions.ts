import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX orchestration_v2_active_provider_selection_idx
    ON orchestration_v2_projection_threads(active_provider_thread_id)
    WHERE active_provider_thread_id IS NOT NULL`;

  // A v2 reader sees the thread selection, but not execution-only changes. Restore
  // the sequence of each foreign selection and departure from the retained log.
  // Copying the latest execution sequence would invalidate unrelated citations.
  const selected = new Map<string, string>();
  const selectors = new Map<string, Set<string>>();
  const owners = new Map<string, string | null>();
  const revisions = new Map<string, number>();
  const select = (thread: string, provider: string | null) => {
    const previous = selected.get(thread);
    if (previous !== undefined) selectors.get(previous)?.delete(thread);
    if (provider === null) {
      selected.delete(thread);
      return;
    }
    selected.set(thread, provider);
    const threads = selectors.get(provider) ?? new Set<string>();
    threads.add(thread);
    selectors.set(provider, threads);
  };

  // A provider without a direct thread can arrive before its node. SQLite
  // takes stream_id from the row with the minimum (unique) sequence.
  const arrivals = yield* sql<{ node: string; sequence: number; stream_id: string }>`
    SELECT json_extract(payload_json, '$.id') AS node, MIN(sequence) AS sequence, stream_id
    FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND application_event_version = 2
      AND event_type = 'node.updated' AND json_valid(payload_json)
      AND json_extract(payload_json, '$.id') IN (
        SELECT json_extract(payload_json, '$.ownerNodeId') FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND application_event_version = 2
          AND event_type = 'provider-thread.updated' AND json_valid(payload_json)
          AND json_extract(payload_json, '$.appThreadId') IS NULL
          AND json_type(payload_json, '$.ownerNodeId') = 'text'
      )
    GROUP BY node ORDER BY MIN(sequence)`;
  const arrived = new Set<string>();
  const waiting = new Map<string, Set<string>>();
  const pending = new Map<string, string>();
  const depart = (provider: string, owner: string | null, stream: string, sequence: number) => {
    for (const thread of selectors.get(provider) ?? []) {
      if (thread === owner) continue;
      select(thread, null);
      if (thread !== stream) revisions.set(thread, sequence);
    }
  };
  let nextNode = 0;
  const resolveNodesThrough = (sequence: number) => {
    while (nextNode < arrivals.length && arrivals[nextNode]!.sequence <= sequence) {
      const node = arrivals[nextNode++]!;
      arrived.add(node.node);
      for (const provider of waiting.get(node.node) ?? []) {
        pending.delete(provider);
        depart(provider, null, node.stream_id, node.sequence);
      }
      waiting.delete(node.node);
    }
  };

  let after = 0;
  while (true) {
    const rows = yield* sql<{
      sequence: number;
      stream_id: string;
      event_type: string;
      id: string;
      selected: string | null;
      owner: string | null;
      queued: number | null;
      ownerNode: string | null;
    }>`SELECT sequence, stream_id, event_type, json_extract(payload_json, '$.id') AS id,
        json_extract(payload_json, '$.activeProviderThreadId') AS selected,
        json_extract(payload_json, '$.appThreadId') AS owner,
        json_extract(payload_json, '$.ownerNodeId') AS ownerNode,
        json_extract(payload_json, '$.status') = 'not_loaded'
          AND json_extract(payload_json, '$.firstRunOrdinal') IS NULL
          AND json_extract(payload_json, '$.nativeThreadRef') IS NULL
          AND json_extract(payload_json, '$.providerSessionId') IS NULL AS queued
      FROM orchestration_events
      WHERE sequence > ${after} AND aggregate_kind = 'thread' AND application_event_version = 2
        AND (event_type = 'provider-thread.updated' OR event_type GLOB 'thread.*')
        AND json_valid(payload_json) AND json_type(payload_json, '$.id') = 'text'
        AND (event_type = 'provider-thread.updated' OR json_type(payload_json, '$.activeProviderThreadId') IS NOT NULL)
      ORDER BY sequence LIMIT 500`;
    for (const row of rows) {
      after = row.sequence;
      resolveNodesThrough(after);
      if (row.event_type !== "provider-thread.updated") {
        if (
          row.selected === null ||
          !owners.has(row.selected) ||
          owners.get(row.selected) === row.id
        ) {
          select(row.id, row.selected);
        }
        continue;
      }
      const previousNode = pending.get(row.id);
      if (previousNode !== undefined) {
        waiting.get(previousNode)?.delete(row.id);
        pending.delete(row.id);
      }
      const wasDirect = owners.get(row.id) != null;
      owners.set(row.id, row.owner);
      if (
        !wasDirect &&
        selectors.has(row.id) &&
        row.owner === null &&
        row.ownerNode !== null &&
        !arrived.has(row.ownerNode)
      ) {
        const providers = waiting.get(row.ownerNode) ?? new Set<string>();
        providers.add(row.id);
        waiting.set(row.ownerNode, providers);
        pending.set(row.id, row.ownerNode);
        continue;
      }
      depart(row.id, row.owner, row.stream_id, row.sequence);
      if (row.owner !== null && !row.queued) {
        select(row.owner, row.id);
        if (row.owner !== row.stream_id) revisions.set(row.owner, row.sequence);
      }
    }
    if (rows.length < 500) break;
  }

  resolveNodesThrough(Infinity);

  for (const [thread, sequence] of revisions) {
    yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence, metadata_sequence)
      SELECT thread_id, ${sequence}, ${sequence} FROM orchestration_v2_projection_threads
      WHERE thread_id = ${thread}
      ON CONFLICT(thread_id) DO UPDATE SET
        sequence = MAX(sequence, excluded.sequence),
        metadata_sequence = MAX(COALESCE(metadata_sequence, 0), excluded.metadata_sequence)`;
  }

  yield* sql`UPDATE orchestration_v2_projection_threads AS target
    SET active_provider_thread_id = NULL,
        payload_json = CASE WHEN json_valid(payload_json)
          THEN json_set(payload_json, '$.activeProviderThreadId', NULL) ELSE payload_json END
    WHERE active_provider_thread_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider
      WHERE provider.provider_thread_id = target.active_provider_thread_id
        AND provider.thread_id IS NOT target.thread_id
        AND (provider.owner_node_id IS NULL OR provider.evidence_owner_thread_id IS NOT NULL)
    )`;
});

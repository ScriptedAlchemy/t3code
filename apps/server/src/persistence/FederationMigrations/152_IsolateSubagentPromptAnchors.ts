import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Prompt hints were once keyed without the thread, so an update could borrow another thread's
  // prompt and lose it when that thread was purged. Copy each such prompt back into its row.
  yield* sql`
    UPDATE orchestration_events AS event
    SET payload_json = json_set(
      json_remove(event.payload_json, '$.promptSequence'),
      '$.prompt', json((SELECT anchor.payload_json -> '$.prompt'
        FROM orchestration_events AS anchor
        WHERE anchor.sequence = json_extract(event.payload_json, '$.promptSequence')))
    )
    WHERE event.sequence IN (
      SELECT borrower.sequence
      FROM orchestration_events AS borrower
      JOIN orchestration_events AS anchor
        ON anchor.sequence = CASE WHEN json_valid(borrower.payload_json)
          THEN json_extract(borrower.payload_json, '$.promptSequence') END
      WHERE borrower.aggregate_kind = 'thread' AND borrower.application_event_version = 2
        AND borrower.event_type IN ('subagent.updated', 'turn-item.updated')
        AND anchor.sequence < borrower.sequence
        AND anchor.stream_id <> borrower.stream_id
        AND anchor.aggregate_kind = 'thread' AND anchor.application_event_version = 2
        AND anchor.event_type = borrower.event_type
        AND CASE WHEN json_valid(anchor.payload_json) AND json_valid(borrower.payload_json) THEN
          json_type(borrower.payload_json, '$.promptSequence') = 'integer'
          AND json_extract(borrower.payload_json, '$.prompt') = ''
          AND json_type(borrower.payload_json, '$.id') = 'text'
          AND json_extract(borrower.payload_json, '$.type') IS
            CASE borrower.event_type WHEN 'turn-item.updated' THEN 'subagent' ELSE NULL END
          AND json_extract(anchor.payload_json, '$.id') = json_extract(borrower.payload_json, '$.id')
          AND json_extract(anchor.payload_json, '$.type') IS json_extract(borrower.payload_json, '$.type')
          AND json_type(anchor.payload_json, '$.promptSequence') IS NULL
          AND json_type(anchor.payload_json, '$.prompt') = 'text'
          ELSE 0 END
    )
  `;
});

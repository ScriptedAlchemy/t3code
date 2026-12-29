import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// Older releases search this index by rowid. Clear it when copying or rebuilding
// projections so a downgrade cannot associate an old hit with a different item.
const toolSearchIndexExists = (sql: SqlClient.SqlClient) =>
  sql<{ readonly found: number }>`
    SELECT 1 AS found FROM sqlite_master WHERE name = 'orchestration_v2_tool_search'
  `.pipe(Effect.map((rows) => rows.length > 0));

export const resetToolSearch = Effect.fn("ToolSearchIndex.reset")(function* (
  sql: SqlClient.SqlClient,
) {
  if (!(yield* toolSearchIndexExists(sql))) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO orchestration_v2_tool_search (orchestration_v2_tool_search)
        VALUES ('delete-all')
      `;
      yield* sql`
        UPDATE orchestration_v2_tool_search_state
        SET cursor = 0,
          backfill_end = (SELECT coalesce(max(rowid), 0) FROM orchestration_v2_projection_turn_items)
        WHERE id = 1
      `;
    }),
  );
});

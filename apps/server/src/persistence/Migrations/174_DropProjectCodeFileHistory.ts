import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The built-in file history cache, derived from checkpoint projections. TraceDecay answers code
// queries now, so nothing reads it and dropping it loses no source data.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS project_code_checkpoint_files`;
  yield* sql`DROP TABLE IF EXISTS project_code_checkpoint_marks`;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A retried run under its thread's Stop fence, when lowering the fence would also release a
  // later run that Stop reached. The thread's next Stop removes these rows.
  yield* sql`
    CREATE TABLE plugin_thread_policy_stop_exceptions (
      thread_id TEXT NOT NULL,
      run_ordinal INTEGER NOT NULL CHECK (run_ordinal > 0),
      PRIMARY KEY (thread_id, run_ordinal)
    )
  `;
});

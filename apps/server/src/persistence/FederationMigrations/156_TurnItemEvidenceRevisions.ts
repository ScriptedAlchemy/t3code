import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Existing rows share a baseline revision, valid only for the same scoped ID.
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items
    ADD COLUMN evidence_revision TEXT NOT NULL DEFAULT 'initial'`;
  yield* sql`CREATE TRIGGER orchestration_v2_turn_item_evidence_revision_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      UPDATE orchestration_v2_projection_turn_items SET evidence_revision = lower(hex(randomblob(16)))
      WHERE turn_item_id = NEW.turn_item_id;
    END`;
  yield* sql`CREATE TRIGGER orchestration_v2_turn_item_evidence_revision_update
    AFTER UPDATE OF turn_item_id, thread_id, run_id, type, status, payload_json
    ON orchestration_v2_projection_turn_items
    WHEN OLD.turn_item_id IS NOT NEW.turn_item_id OR OLD.thread_id IS NOT NEW.thread_id
      OR OLD.run_id IS NOT NEW.run_id OR OLD.type IS NOT NEW.type OR OLD.status IS NOT NEW.status
      OR OLD.payload_json IS NOT NEW.payload_json
    BEGIN
      UPDATE orchestration_v2_projection_turn_items SET evidence_revision = lower(hex(randomblob(16)))
      WHERE turn_item_id = NEW.turn_item_id;
    END`;
});

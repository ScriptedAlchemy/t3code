import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE plugin_thread_policy_work_keys (
      parent_thread_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      kind_local_id TEXT NOT NULL,
      kind_contract_version TEXT NOT NULL,
      binding_revision INTEGER NOT NULL,
      key TEXT NOT NULL,
      child_thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      PRIMARY KEY (parent_thread_id, task_id, plugin_id, domain_id, kind_local_id, kind_contract_version, binding_revision, key)
    )
  `;
  // A run's ownership can be released while its key must stay reserved. Runs created before this
  // table existed are recovered from their retained creation events.
  yield* sql`
    INSERT OR IGNORE INTO plugin_thread_policy_work_keys (
      parent_thread_id, task_id, plugin_id, domain_id, kind_local_id, kind_contract_version,
      binding_revision, key, child_thread_id, run_id
    )
    SELECT
      json_extract(event.payload_json, '$.policyWork.parentThreadId'),
      json_extract(event.payload_json, '$.policyWork.taskId'),
      json_extract(event.payload_json, '$.policyWork.owner.pluginId'),
      json_extract(event.payload_json, '$.policyWork.owner.domainId'),
      json_extract(event.payload_json, '$.policyWork.owner.kindLocalId'),
      json_extract(event.payload_json, '$.policyWork.owner.kindContractVersion'),
      json_extract(event.payload_json, '$.policyWork.owner.bindingRevision'),
      json_extract(event.payload_json, '$.policyWork.owner.key'),
      json_extract(event.payload_json, '$.threadId'),
      json_extract(event.payload_json, '$.id')
    FROM orchestration_events AS event
    WHERE event.event_type = 'run.created'
      AND json_extract(event.payload_json, '$.policyWork.key') IS NOT NULL
  `;
});

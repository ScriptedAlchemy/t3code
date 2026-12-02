// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import { scoringDomain, scoringIdentity } from "@t3tools/plugin-thread-context/scoring-metadata";

export const FEATURE_SCORING_SMOKE_RUN_ID = "feature-scoring-smoke-run";
export const FEATURE_SCORING_SMOKE_CHECKPOINT_ID = "feature-scoring-smoke-checkpoint";
export const FEATURE_SCORING_SMOKE_RESULT_TEXT =
  "The completed result implements the requested change and verifies its behavior with focused tests.";
const FEATURE_SCORING_SMOKE_SCORE = 87;

export interface FeatureScoringSmokeSeed {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly checkpointId: string;
  readonly taskId: string;
  readonly resultText: string;
}

export function readFeatureScoringSmokeEvidence(filename: string) {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  try {
    database.exec("BEGIN");
    const receipts = database
      .prepare(`
      SELECT thread_id, run_id, phase, task_id,
        json_extract(payload_json, '$.checkpointId') AS checkpoint_id,
        json_extract(payload_json, '$.status') AS status,
        json_extract(payload_json, '$.resultText') AS result_text,
        json_extract(payload_json, '$.resultTruncated') AS result_truncated
      FROM plugin_finalization_receipts WHERE plugin_id = ?
    `)
      .all(scoringIdentity.pluginId);
    NodeAssert.equal(receipts.length, 1, "Exactly one committed checkpoint must schedule scoring.");
    const receipt = receipts[0];
    NodeAssert.ok(receipt);
    NodeAssert.equal(receipt.phase, "checkpoint-ready");
    NodeAssert.equal(receipt.run_id, FEATURE_SCORING_SMOKE_RUN_ID);
    NodeAssert.equal(receipt.checkpoint_id, FEATURE_SCORING_SMOKE_CHECKPOINT_ID);
    NodeAssert.equal(receipt.status, "completed");
    NodeAssert.equal(receipt.result_text, FEATURE_SCORING_SMOKE_RESULT_TEXT);
    NodeAssert.equal(receipt.result_truncated, 0);

    const tasks = database
      .prepare(`
      SELECT effect_id, thread_id, status, attempt_count,
        json_extract(payload_json, '$.scope.environmentId') AS environment_id,
        json_extract(payload_json, '$.scope.projectId') AS project_id,
        json_extract(payload_json, '$.task.payload.runId') AS run_id,
        json_extract(payload_json, '$.task.payload.checkpointId') AS checkpoint_id,
        json_extract(payload_json, '$.task.payload.resultText') AS result_text,
        json_extract(payload_json, '$.policy.recovery') AS recovery
      FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'plugin.task' AND json_extract(payload_json, '$.pluginId') = ?
    `)
      .all(scoringIdentity.pluginId);
    NodeAssert.equal(tasks.length, 1);
    const task = tasks[0];
    NodeAssert.ok(task);
    NodeAssert.equal(task.effect_id, receipt.task_id);
    NodeAssert.equal(task.status, "succeeded");
    NodeAssert.equal(task.attempt_count, 1);
    NodeAssert.equal(task.thread_id, receipt.thread_id);
    NodeAssert.equal(task.run_id, receipt.run_id);
    NodeAssert.equal(task.checkpoint_id, receipt.checkpoint_id);
    NodeAssert.equal(task.result_text, receipt.result_text);
    NodeAssert.equal(task.recovery, "replay-safe");

    const aggregates = database
      .prepare(`
      SELECT thread_id, revision,
        json_extract(snapshot_json, '$.scope.environmentId') AS environment_id,
        json_extract(snapshot_json, '$.scope.projectId') AS project_id,
        json_extract(snapshot_json, '$.state.epoch') AS epoch,
        json_extract(snapshot_json, '$.state.latest.runId') AS run_id,
        json_extract(snapshot_json, '$.state.latest.checkpointId') AS checkpoint_id,
        json_extract(snapshot_json, '$.state.latest.score') AS score,
        json_extract(snapshot_json, '$.state.latest.summary') AS summary,
        json_extract(snapshot_json, '$.state.latest.evidenceTruncated') AS evidence_truncated
      FROM plugin_domain_aggregates WHERE plugin_id = ? AND domain_id = ?
    `)
      .all(scoringIdentity.pluginId, scoringDomain.localId);
    NodeAssert.equal(
      aggregates.length,
      1,
      "The production worker must create the score aggregate.",
    );
    const aggregate = aggregates[0];
    NodeAssert.ok(aggregate);
    NodeAssert.equal(aggregate.revision, 1);
    NodeAssert.equal(aggregate.epoch, 0);
    NodeAssert.equal(aggregate.thread_id, receipt.thread_id);
    NodeAssert.equal(aggregate.environment_id, task.environment_id);
    NodeAssert.equal(aggregate.project_id, task.project_id);
    NodeAssert.equal(aggregate.run_id, receipt.run_id);
    NodeAssert.equal(aggregate.checkpoint_id, receipt.checkpoint_id);
    NodeAssert.equal(aggregate.score, FEATURE_SCORING_SMOKE_SCORE);
    NodeAssert.equal(aggregate.summary, "The result is clear and complete.");
    NodeAssert.equal(aggregate.evidence_truncated, 0);

    const completions = database
      .prepare(`
      SELECT command_id,
        json_extract(receipt_json, '$.commandName') AS command_name,
        json_extract(receipt_json, '$.value.runId') AS run_id,
        json_extract(receipt_json, '$.value.checkpointId') AS checkpoint_id,
        json_extract(receipt_json, '$.value.score') AS score
      FROM plugin_domain_commands WHERE plugin_id = ? AND domain_id = ?
    `)
      .all(scoringIdentity.pluginId, scoringDomain.localId);
    NodeAssert.equal(completions.length, 1);
    const completion = completions[0];
    NodeAssert.ok(completion);
    NodeAssert.equal(completion.command_name, "task.complete");
    NodeAssert.equal(completion.run_id, receipt.run_id);
    NodeAssert.equal(completion.checkpoint_id, receipt.checkpoint_id);
    NodeAssert.equal(completion.score, FEATURE_SCORING_SMOKE_SCORE);

    const events = database
      .prepare(`
      SELECT thread_id,
        json_extract(observation_json, '$.commandId') AS command_id,
        json_extract(observation_json, '$.event.localId') AS local_id,
        json_extract(observation_json, '$.event.payload.runId') AS run_id,
        json_extract(observation_json, '$.event.payload.checkpointId') AS checkpoint_id,
        json_extract(observation_json, '$.event.payload.score') AS score
      FROM plugin_domain_events WHERE plugin_id = ? AND domain_id = ?
    `)
      .all(scoringIdentity.pluginId, scoringDomain.localId);
    NodeAssert.equal(events.length, 1);
    const event = events[0];
    NodeAssert.ok(event);
    NodeAssert.equal(event.local_id, "scored");
    NodeAssert.equal(event.command_id, completion.command_id);
    NodeAssert.equal(event.thread_id, receipt.thread_id);
    NodeAssert.equal(event.run_id, receipt.run_id);
    NodeAssert.equal(event.checkpoint_id, receipt.checkpoint_id);
    NodeAssert.equal(event.score, FEATURE_SCORING_SMOKE_SCORE);

    const run = database
      .prepare(`
      SELECT thread_id, status, json_extract(payload_json, '$.checkpointId') AS checkpoint_id
      FROM orchestration_v2_projection_runs WHERE run_id = ?
    `)
      .get(FEATURE_SCORING_SMOKE_RUN_ID);
    NodeAssert.ok(run);
    NodeAssert.equal(run.thread_id, receipt.thread_id);
    NodeAssert.equal(run.status, "completed");
    NodeAssert.equal(run.checkpoint_id, receipt.checkpoint_id);
    const checkpoint = database
      .prepare(`
      SELECT thread_id, json_extract(payload_json, '$.runId') AS run_id,
        json_extract(payload_json, '$.status') AS status
      FROM orchestration_v2_projection_checkpoints WHERE checkpoint_id = ?
    `)
      .get(FEATURE_SCORING_SMOKE_CHECKPOINT_ID);
    NodeAssert.ok(checkpoint);
    NodeAssert.equal(checkpoint.thread_id, receipt.thread_id);
    NodeAssert.equal(checkpoint.run_id, receipt.run_id);
    NodeAssert.equal(checkpoint.status, "ready");
    const notices = database
      .prepare(`
      SELECT thread_id, json_extract(payload_json, '$.message') AS message
      FROM orchestration_v2_projection_turn_items
      WHERE json_extract(payload_json, '$.type') = 'system_notice'
        AND json_extract(payload_json, '$.title') = ?
    `)
      .all(scoringIdentity.pluginId);
    NodeAssert.equal(notices.length, 1);
    NodeAssert.equal(notices[0]?.thread_id, receipt.thread_id);
    NodeAssert.equal(notices[0]?.message, "Result scored: 87/100");

    return {
      pluginId: scoringIdentity.pluginId,
      domainId: scoringDomain.localId,
      receipt,
      task,
      aggregate,
      completion,
      event,
      run,
      checkpoint,
      notices,
    };
  } finally {
    database.close();
  }
}

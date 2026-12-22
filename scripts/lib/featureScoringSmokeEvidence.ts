import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import { scoringDomain, scoringIdentity } from "@t3tools/plugin-thread-context/scoring-metadata";

import { scoringFixtureReply } from "../../examples/plugin-thread-context/scripts/scoring-model.ts";

export const FEATURE_SCORING_SMOKE_RUN_ID = "feature-scoring-smoke-run";
export const FEATURE_SCORING_SMOKE_CHECKPOINT_ID = "feature-scoring-smoke-checkpoint";
export const FEATURE_SCORING_SMOKE_RESULT_TEXT =
  "The completed result implements the requested change and verifies its behavior with focused tests.";

export interface FeatureScoringSmokeSeed {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly checkpointId: string;
  readonly taskId: string;
  readonly resultText: string;
}

export function readFeatureScoringSmokeEvidence(filename: string, seed: FeatureScoringSmokeSeed) {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  const { pluginId } = scoringIdentity;
  const { localId: domainId } = scoringDomain;
  const { threadId, projectId, environmentId, runId, checkpointId, taskId, resultText } = seed;
  const result = { runId, checkpointId, evidenceTruncated: false, ...scoringFixtureReply };
  try {
    database.exec("BEGIN");
    const checkpoint = database
      .prepare(`
        SELECT runs.thread_id, runs.status AS run_status,
          json_extract(checkpoints.payload_json, '$.status') AS checkpoint_status
        FROM orchestration_v2_projection_runs AS runs
        JOIN orchestration_v2_projection_checkpoints AS checkpoints
          ON checkpoints.checkpoint_id = json_extract(runs.payload_json, '$.checkpointId')
          AND checkpoints.thread_id = runs.thread_id
          AND json_extract(checkpoints.payload_json, '$.runId') = runs.run_id
        WHERE runs.run_id = ? AND checkpoints.checkpoint_id = ?
      `)
      .all(runId, checkpointId)
      .map((row) => ({ ...row }));
    NodeAssert.deepStrictEqual(checkpoint, [
      {
        thread_id: threadId,
        run_status: "completed",
        checkpoint_status: "ready",
      },
    ]);

    const receipts = database
      .prepare(`
        SELECT thread_id, run_id, phase, task_id,
          json_extract(payload_json, '$.checkpointId') AS checkpoint_id,
          json_extract(payload_json, '$.status') AS status,
          json_extract(payload_json, '$.resultText') AS result_text,
          json_extract(payload_json, '$.resultTruncated') AS result_truncated
        FROM plugin_finalization_receipts WHERE plugin_id = ?
      `)
      .all(pluginId)
      .map((row) => ({ ...row }));
    NodeAssert.deepStrictEqual(
      receipts,
      [
        {
          thread_id: threadId,
          run_id: runId,
          phase: "checkpoint-ready",
          task_id: taskId,
          checkpoint_id: checkpointId,
          status: "completed",
          result_text: resultText,
          result_truncated: 0,
        },
      ],
      "Exactly one trigger receipt must retain the checkpoint evidence.",
    );

    const tasks = database
      .prepare(`
        SELECT effect_id, thread_id, status, attempt_count
        FROM orchestration_v2_effect_outbox
        WHERE effect_type = 'plugin.task' AND json_extract(payload_json, '$.pluginId') = ?
      `)
      .all(pluginId)
      .map((row) => ({ ...row }));
    NodeAssert.deepStrictEqual(
      tasks,
      [
        {
          effect_id: taskId,
          thread_id: threadId,
          status: "succeeded",
          attempt_count: 1,
        },
      ],
      "The packaged worker must settle the seeded task on its first attempt.",
    );

    const aggregates = database
      .prepare(`SELECT revision, snapshot_json FROM plugin_domain_aggregates
        WHERE plugin_id = ? AND domain_id = ?`)
      .all(pluginId, domainId)
      .map((row) => ({ revision: row.revision, snapshot: JSON.parse(String(row.snapshot_json)) }));
    NodeAssert.equal(aggregates.length, 1);
    const aggregate = aggregates[0]!;
    NodeAssert.equal(aggregate.revision, 1);
    NodeAssert.deepStrictEqual(aggregate.snapshot.scope, { environmentId, projectId, threadId });
    NodeAssert.deepStrictEqual(aggregate.snapshot.state, { epoch: 0, latest: result });

    const completions = database
      .prepare(`SELECT command_id, receipt_json FROM plugin_domain_commands
        WHERE plugin_id = ? AND domain_id = ?`)
      .all(pluginId, domainId)
      .map((row) => ({ commandId: row.command_id, receipt: JSON.parse(String(row.receipt_json)) }));
    NodeAssert.equal(completions.length, 1);
    const completion = completions[0]!;
    NodeAssert.equal(completion.receipt.commandName, "task.complete");
    NodeAssert.deepStrictEqual(completion.receipt.value, result);

    const events = database
      .prepare(`SELECT thread_id, observation_json FROM plugin_domain_events
        WHERE plugin_id = ? AND domain_id = ?`)
      .all(pluginId, domainId)
      .map((row) => ({
        threadId: row.thread_id,
        observation: JSON.parse(String(row.observation_json)),
      }));
    NodeAssert.equal(events.length, 1);
    const event = events[0]!;
    NodeAssert.equal(event.threadId, threadId);
    NodeAssert.equal(event.observation.commandId, completion.commandId);
    NodeAssert.deepStrictEqual(event.observation.event, {
      localId: "scored",
      version: 1,
      payload: result,
    });

    const notices = database
      .prepare(`
        SELECT thread_id, json_extract(payload_json, '$.message') AS message
        FROM orchestration_v2_projection_turn_items
        WHERE type = 'system_notice' AND json_extract(payload_json, '$.title') = ?
      `)
      .all(pluginId)
      .map((row) => ({ ...row }));
    NodeAssert.deepStrictEqual(notices, [
      {
        thread_id: threadId,
        message: `Result scored: ${scoringFixtureReply.score}/100`,
      },
    ]);

    return { checkpoint, receipts, tasks, aggregate, completion, event, notices };
  } finally {
    database.close();
  }
}

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "effect-rstest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../orchestration-v2/deferredCommandMessage.ts";

import { federationManifest } from "./FederationMigrations.ts";
import { checkMigrationHistory, migrationManifest, runMigrations } from "./Migrations.ts";
import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import RemoveRedundantProjectionIndexes from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import OrchestrationV2 from "./Migrations/055_OrchestrationV2.ts";
import ShellStopRequestIndex from "./Migrations/078_ShellStopRequestIndex.ts";

const upstreamHistory = [
  ...migrationManifest.filter(([id]) => id < 68).map(([id, name]) => ({ id, name })),
  ...[
    "ShellStopRequestIndex",
    "ThreadMessageSearch",
    "PeerLinks",
    "PeerLinkFence",
    "WaitingLinkRequestIndex",
    "ActiveTurnItemIndexes",
    "ExcludeAttachmentPlaceholdersFromSearch",
    "SubagentDeliveryState",
    "ProjectionProjectsPinArchive",
    "RepairBooleanSettledOverride",
    "DropOrchestrationEventCorrelationIndex",
    "DelegatedRecoveryIndexes",
    "ScheduledTaskThreadMode",
    "ProjectionMessageSearchText",
    "TurnItemConversationIndex",
    "CommandReadIndexes",
    "LastExecutedRunIndex",
    "TurnItemCounts",
    "QueuedTurnInputIndex",
    "ProjectionProjectsCustomTitle",
    "TurnItemTypeStatusIndex",
    "ShellThreadReadIndexes",
    "AuthConnectDevices",
    "AuthConnectDeniedRequests",
    "QueuedTurnInputIndexJsonValid",
    "ProviderTurnAttemptIndex",
    "TurnItemMessageOrdinalIndex",
    "TurnItemInlineWorkOutput",
    "RepairStaleTitleRegeneration",
    "IssueTrackerBindings",
    "ActiveShellIndexIndexes",
    "BackgroundRecoveryIndexes",
    "TurnStartReadIndexes",
    "DelegatedTaskReadIndexes",
    "ThreadItemCounts",
    "IssueTrackerAdditionalScopes",
    "ProjectionProjectsTrackedFolders",
    "TaskFolders",
    "WorktreePathKeyIndex",
    "DeferredSlashCommandIndex",
    "AgentFeedback",
    "IssueTrackerAccounts",
    "Workflows",
    "SupersededRunAttemptIndex",
    "LayoutCommandApprovals",
    "WorkflowSkippedRuns",
    "WorkflowRunIndexes",
    "WorkflowRunTags",
    "ForkHistoryMembership",
    "WorkflowMailSender",
    "WorkflowPools",
    "WorkflowRunSubject",
    "PeerLinkReachabilityErrors",
    "AgentFeedbackErrorCode",
    "WorkflowOpenedRunReceipts",
    "WorkflowRunTagIndex",
    "PullRequestThreadIndex",
    "WorkflowRunReferenceLookup",
    "ScheduledTaskPendingOutcome",
    "ScheduledRunPromptIndex",
    "RunRestartContinuationIndex",
    "PendingSettleScripts",
    "CleanMessageSearchIndex",
    "WorkflowRunResultPreviews",
    "DropCommandReceiptSequenceIndex",
    "StripStoredToolOutputImageBytes",
    "RefreshLinkLabelSearchText",
    "ScheduledTaskGateScript",
    "DropUnusedNodeAndTurnItemIndexes",
    "EffectClaimIndex",
    "ActiveShellIndexDelegatedFrom",
    "TurnItemFoldPlanningIndexes",
    "LimitRecoveryWakeIndex",
    "PendingHandoffIndex",
    "ThreadWorktreeLookupIndex",
    "IssueThreadIndex",
    "ScheduledTaskSendMode",
    "SubagentResultTransferIndex",
    "EffectOutboxPruneIndex",
    "WorkflowStepThreadIndex",
    "HomeWidgets",
    "HomeWidgetInlineWorkOutput",
    "ActiveThreadGroupIndex",
    "WebhookTaskDueIndex",
    "GuestShareLookupIndex",
    "RunUpdatedEventIndex",
    "WorkflowRunsByWorkflowIndex",
    "WorkflowExpiryIndexes",
    "WorkflowRunningStepIndex",
    "FreshContextRunIndex",
    "WorkflowRunsParentWaitIndex",
    "LiveRunForkIndex",
    "ProjectSettledThreadsIndex",
    "TimelineHistoryReadIndexes",
    "LegacyCommandReceiptsIndex",
    "ThreadMessageCjkSearch",
    "ProviderThreadNativeIdIndex",
    "ProviderTurnUsageIndex",
    "PendingMergeBackTransferIndex",
    "RemoteDelegatedTaskIndex",
    "TurnPlanningIndexes",
    "LiveWindowReadIndexes",
    "TaskFolderBaseBranch",
    "DeletedThreadWorktreeIndex",
    "PullRequestWatchCandidateIndex",
    "RemoteResultIndex",
  ].map((name, index) => ({ id: 68 + index, name })),
];

const databaseSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string; readonly sql: string | null }>`
    SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name
  `;
  return Object.fromEntries(
    rows.map((row) => [
      row.name,
      row.sql
        ?.replace(/\s+/g, " ")
        .replace(/ ?([(),]) ?/g, "$1")
        .trim() ?? null,
    ]),
  );
});

/** Builds the database an upstream release leaves behind, under upstream's own migration ids. */
const upstreamDatabase = Effect.fn("test.upstreamDatabase")(function* (through: number) {
  const sql = yield* SqlClient.SqlClient;
  const { core } = yield* Effect.promise(() => import("./MigrationPrograms.ts"));
  const forkIds = new Map<string, number>(migrationManifest.map(([id, name]) => [name, id]));
  // The fork folded these three into its migration 80, so they have no program of their own.
  const folded: Record<string, Effect.Effect<unknown, SqlError.SqlError>> = {
    PeerLinks: sql`
      CREATE TABLE peer_environment_links (
        environment_id TEXT PRIMARY KEY, secret_name TEXT NOT NULL, label TEXT NOT NULL,
        urls_json TEXT NOT NULL, access TEXT NOT NULL, linked_at TEXT NOT NULL,
        expires_at TEXT NOT NULL, last_reached_at TEXT, last_error TEXT
      )`,
    PeerLinkFence: sql`
      ALTER TABLE peer_environment_links ADD COLUMN fenced INTEGER NOT NULL DEFAULT 0`,
    WaitingLinkRequestIndex: sql`
      CREATE INDEX orchestration_v2_projection_turn_items_waiting_link_idx
      ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
      WHERE type = 'link_request' AND status = 'waiting'`,
  };
  yield* runMigrations({ toMigrationInclusive: 67 });
  for (const { id, name } of upstreamHistory) {
    if (id < 68 || id > through) continue;
    const program = folded[name] ?? core.get(forkIds.get(name)!);
    assert.isDefined(program, name);
    yield* program!;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at)
      VALUES (${id}, ${name}, ${`2026-12-01 00:00:${String(id % 60).padStart(2, "0")}`})`;
  }
});

const userRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    messages: yield* sql`SELECT message_id, thread_id, role, streaming, created_at, updated_at,
      payload_json FROM orchestration_v2_projection_messages ORDER BY message_id`,
    runs: yield* sql`SELECT run_id, thread_id, ordinal, status, payload_json
      FROM orchestration_v2_projection_runs ORDER BY run_id`,
    items: yield* sql`SELECT turn_item_id, ordinal FROM orchestration_v2_projection_turn_items`,
    links: yield* sql`SELECT * FROM peer_environment_links ORDER BY environment_id`,
    knowledge:
      yield* sql`SELECT name FROM sqlite_schema WHERE name = 'project_knowledge_facts'`.pipe(
        Effect.flatMap((rows) =>
          rows.length === 0 ? Effect.succeed([]) : sql`SELECT * FROM project_knowledge_facts`,
        ),
      ),
  };
});

const seedUserRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
    VALUES ('kept', 'thread-1', 'user', 0, '2026-12-01', '2026-12-01', '{"text":"keep me"}'),
      ('kept-cjk', 'thread-1', 'user', 0, '2026-12-01', '2026-12-01', '{"text":"部署到生产环境"}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
    VALUES ('item', 'thread-1', 2048, 'dynamic_tool', 'completed', '2026-12-01', '{}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES ('run', 'thread-1', 1, 'codex', 'completed', '2026-12-01', '2026-12-01',
      '{"contextHandoffId":"handoff"}')`;
  yield* sql`INSERT INTO peer_environment_links
    (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced)
    VALUES ('peer', 'secret', 'Box', '["https://box.example"]', 'auto', '2026-12-01', '2027-01-01', 1)`;
});

const seedPreview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 52 });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({ "53_OrchestrationV2": OrchestrationV2 }),
  });
  yield* sql`
    INSERT INTO orchestration_v2_legacy_imports
      (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count)
    VALUES ('preview-thread', '2026-09-15', '2026-09-15', '2026-09-16', 42)
  `;
  yield* sql`
    UPDATE effect_sql_migrations SET created_at = '2026-09-15 00:00:00' WHERE migration_id = 53
  `;
});

describe("V2 preview upgrade", () => {
  it.effect("upgrades a published preview without replaying V2 or losing import progress", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      const imports = yield* sql`SELECT * FROM orchestration_v2_legacy_imports`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "McpAppModelContext"],
        [60, "ThreadSnapshotWindowIndexes"],
        [61, "PullRequestReviewGuides"],
        [62, "ThreadFailureLookupIndex"],
        [63, "DropUnusedV1Projections"],
        [64, "CanonicalizeThreadPullRequestLinks"],
        [65, "CodexUsageNativeTurnIndex"],
        [66, "RepairClientSettlementTimestamps"],
        [67, "WebhookDedupe"],
        [68, "ProjectKnowledge"],
        [69, "ProjectKnowledgeDeliveries"],
        [70, "ProjectKnowledgeHistory"],
        [71, "ProjectCodeFileHistory"],
        [72, "ProjectKnowledgeAssistedRuns"],
        [73, "ConversationSummaries"],
        [74, "ProjectKnowledgeSearchReceiptExpiry"],
        [75, "ProjectLoomTimeIndexes"],
        [76, "ProjectCodeFileHistoryPages"],
        [77, "ProjectLoomBoundedReads"],
        [78, "ShellStopRequestIndex"],
        [79, "ThreadMessageSearch"],
        [80, "ProjectIntelligenceAndCrossEnvironment"],
        [81, "ProjectKnowledgeMessageDeliveries"],
        [82, "ActiveTurnItemIndexes"],
        [83, "ExcludeAttachmentPlaceholdersFromSearch"],
        [84, "SubagentDeliveryState"],
        [85, "ProjectionProjectsPinArchive"],
        [86, "RepairBooleanSettledOverride"],
        [87, "DropOrchestrationEventCorrelationIndex"],
        [88, "ModelEvaluations"],
        [89, "DelegatedRecoveryIndexes"],
        [90, "ScheduledTaskThreadMode"],
        [91, "DropProjectLoomIndexes"],
        [92, "ProjectKnowledgeSavedLifecycle"],
        [93, "ProjectKnowledgeLearningQueue"],
        [94, "ConversationSummaryPosition"],
        [95, "RetireInferenceRouteInstances"],
        [96, "ProjectKnowledgeViews"],
        [97, "RepairSerializedModelSelectionOptions"],
        [98, "ProjectionMessageSearchText"],
        [99, "TurnItemConversationIndex"],
        [100, "CommandReadIndexes"],
        [101, "LastExecutedRunIndex"],
        [102, "TurnItemCounts"],
        [103, "QueuedTurnInputIndex"],
        [104, "ProjectionProjectsCustomTitle"],
        [105, "TurnItemTypeStatusIndex"],
        [106, "ShellThreadReadIndexes"],
        [107, "AuthConnectDevices"],
        [108, "AuthConnectDeniedRequests"],
        [109, "QueuedTurnInputIndexJsonValid"],
        [110, "ProviderTurnAttemptIndex"],
        [111, "TurnItemMessageOrdinalIndex"],
        [112, "TurnItemInlineWorkOutput"],
        [113, "RepairSubagentGroups"],
        [114, "ProjectKnowledgeRecallIndex"],
        [115, "ProjectKnowledgeFactVerdict"],
        [116, "ConversationSummarySearch"],
        [117, "ToolOutputSearch"],
        [118, "RepairStaleTitleRegeneration"],
        [119, "IssueTrackerBindings"],
        [120, "ActiveShellIndexIndexes"],
        [121, "ProjectMemoryCuration"],
        [122, "BackgroundRecoveryIndexes"],
        [123, "TurnStartReadIndexes"],
        [124, "DelegatedTaskReadIndexes"],
        [125, "ThreadItemCounts"],
        [126, "IssueTrackerAdditionalScopes"],
        [127, "ProjectionProjectsTrackedFolders"],
        [128, "TaskFolders"],
        [129, "WorktreePathKeyIndex"],
        [130, "DeferredSlashCommandIndex"],
        [131, "AgentFeedback"],
        [132, "IssueTrackerAccounts"],
        [133, "Workflows"],
        [134, "SupersededRunAttemptIndex"],
        [135, "LayoutCommandApprovals"],
        [136, "WorkflowSkippedRuns"],
        [137, "WorkflowRunIndexes"],
        [138, "WorkflowRunTags"],
        [139, "ForkHistoryMembership"],
        [140, "WorkflowMailSender"],
        [141, "WorkflowPools"],
        [142, "WorkflowRunSubject"],
        [143, "PeerLinkReachabilityErrors"],
        [144, "AgentFeedbackErrorCode"],
        [145, "WorkflowOpenedRunReceipts"],
        [146, "WorkflowRunTagIndex"],
        [147, "PullRequestThreadIndex"],
        [148, "WorkflowRunReferenceLookup"],
        [149, "ScheduledTaskPendingOutcome"],
        [150, "ScheduledRunPromptIndex"],
        [151, "RunRestartContinuationIndex"],
        [152, "PendingSettleScripts"],
        [153, "CleanMessageSearchIndex"],
        [154, "WorkflowRunResultPreviews"],
        [155, "DropCommandReceiptSequenceIndex"],
        [156, "StripStoredToolOutputImageBytes"],
        [157, "RemoveGroupConversations"],
        [158, "RefreshLinkLabelSearchText"],
        [159, "ScheduledTaskGateScript"],
        [160, "DropUnusedNodeAndTurnItemIndexes"],
        [161, "EffectClaimIndex"],
        [162, "ActiveShellIndexDelegatedFrom"],
        [163, "TurnItemFoldPlanningIndexes"],
        [164, "LimitRecoveryWakeIndex"],
        [165, "PendingHandoffIndex"],
        [166, "ThreadWorktreeLookupIndex"],
        [167, "IssueThreadIndex"],
        [168, "ScheduledTaskSendMode"],
        [169, "SubagentResultTransferIndex"],
        [170, "EffectOutboxPruneIndex"],
        [171, "WorkflowStepThreadIndex"],
        [172, "HomeWidgets"],
        [173, "HomeWidgetInlineWorkOutput"],
        [174, "ActiveThreadGroupIndex"],
        [175, "WebhookTaskDueIndex"],
        [176, "GuestShareLookupIndex"],
        [177, "RunUpdatedEventIndex"],
        [178, "WorkflowRunsByWorkflowIndex"],
        [179, "WorkflowExpiryIndexes"],
        [180, "WorkflowRunningStepIndex"],
        [181, "FreshContextRunIndex"],
        [182, "WorkflowRunsParentWaitIndex"],
        [183, "LiveRunForkIndex"],
        [184, "ProjectSettledThreadsIndex"],
        [185, "TimelineHistoryReadIndexes"],
        [186, "LegacyCommandReceiptsIndex"],
        [187, "ThreadMessageCjkSearch"],
        [188, "ProviderThreadNativeIdIndex"],
        [189, "ProviderTurnUsageIndex"],
        [190, "PendingMergeBackTransferIndex"],
        [191, "RemoteDelegatedTaskIndex"],
        [192, "TurnPlanningIndexes"],
        [193, "LiveWindowReadIndexes"],
        [194, "TaskFolderBaseBranch"],
        [195, "DeletedThreadWorktreeIndex"],
        [196, "PullRequestWatchCandidateIndex"],
        [197, "RemoteResultIndex"],
        ...federationManifest,
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_legacy_imports`, imports);
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        history.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id = 55`,
        [{ created_at: "2026-09-15 00:00:00" }],
      );
      yield* sql`
        INSERT INTO pull_request_files_viewed
          (provider, host, repository, number, viewer, path, revision, viewed_at)
        VALUES ('github', 'github.com', 'owner/repo', 1, 'viewer', 'file.ts', 'revision', '2026-09-17')
      `;
      assert.strictEqual((yield* sql`SELECT * FROM pull_request_files_viewed`).length, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([false, true])(
    "upgrades preview migration 54 with index cleanup %s",
    (withIndexes) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 52 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            "53_PullRequestFilesViewed": PullRequestFilesViewed,
            "54_OrchestrationV2": OrchestrationV2,
            ...(withIndexes
              ? { "55_RemoveRedundantProjectionIndexes": RemoveRedundantProjectionIndexes }
              : {}),
          }),
        });
        yield* runMigrations();
        assert.deepStrictEqual(yield* runMigrations(), []);
        const history = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
        assert.deepStrictEqual(
          history.map((row) => [row.migration_id, row.name] as const),
          migrationManifest,
        );
        const columns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(projection_threads)`;
        assert.ok(columns.some((column) => column.name === "auto_settle_disabled_at"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rolls back schema and ledger together on failure and can retry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`
        CREATE TRIGGER fail_preview_upgrade BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.name = 'PullRequestFilesViewed'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
      `;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 53`,
        [{ migration_id: 53, name: "OrchestrationV2" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'pull_request_files_viewed'`,
        [],
      );
      assert.strictEqual((yield* sql`SELECT * FROM orchestration_v2_legacy_imports`).length, 1);
      yield* sql`DROP TRIGGER fail_preview_upgrade`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "McpAppModelContext"],
        [60, "ThreadSnapshotWindowIndexes"],
        [61, "PullRequestReviewGuides"],
        [62, "ThreadFailureLookupIndex"],
        [63, "DropUnusedV1Projections"],
        [64, "CanonicalizeThreadPullRequestLinks"],
        [65, "CodexUsageNativeTurnIndex"],
        [66, "RepairClientSettlementTimestamps"],
        [67, "WebhookDedupe"],
        [68, "ProjectKnowledge"],
        [69, "ProjectKnowledgeDeliveries"],
        [70, "ProjectKnowledgeHistory"],
        [71, "ProjectCodeFileHistory"],
        [72, "ProjectKnowledgeAssistedRuns"],
        [73, "ConversationSummaries"],
        [74, "ProjectKnowledgeSearchReceiptExpiry"],
        [75, "ProjectLoomTimeIndexes"],
        [76, "ProjectCodeFileHistoryPages"],
        [77, "ProjectLoomBoundedReads"],
        [78, "ShellStopRequestIndex"],
        [79, "ThreadMessageSearch"],
        [80, "ProjectIntelligenceAndCrossEnvironment"],
        [81, "ProjectKnowledgeMessageDeliveries"],
        [82, "ActiveTurnItemIndexes"],
        [83, "ExcludeAttachmentPlaceholdersFromSearch"],
        [84, "SubagentDeliveryState"],
        [85, "ProjectionProjectsPinArchive"],
        [86, "RepairBooleanSettledOverride"],
        [87, "DropOrchestrationEventCorrelationIndex"],
        [88, "ModelEvaluations"],
        [89, "DelegatedRecoveryIndexes"],
        [90, "ScheduledTaskThreadMode"],
        [91, "DropProjectLoomIndexes"],
        [92, "ProjectKnowledgeSavedLifecycle"],
        [93, "ProjectKnowledgeLearningQueue"],
        [94, "ConversationSummaryPosition"],
        [95, "RetireInferenceRouteInstances"],
        [96, "ProjectKnowledgeViews"],
        [97, "RepairSerializedModelSelectionOptions"],
        [98, "ProjectionMessageSearchText"],
        [99, "TurnItemConversationIndex"],
        [100, "CommandReadIndexes"],
        [101, "LastExecutedRunIndex"],
        [102, "TurnItemCounts"],
        [103, "QueuedTurnInputIndex"],
        [104, "ProjectionProjectsCustomTitle"],
        [105, "TurnItemTypeStatusIndex"],
        [106, "ShellThreadReadIndexes"],
        [107, "AuthConnectDevices"],
        [108, "AuthConnectDeniedRequests"],
        [109, "QueuedTurnInputIndexJsonValid"],
        [110, "ProviderTurnAttemptIndex"],
        [111, "TurnItemMessageOrdinalIndex"],
        [112, "TurnItemInlineWorkOutput"],
        [113, "RepairSubagentGroups"],
        [114, "ProjectKnowledgeRecallIndex"],
        [115, "ProjectKnowledgeFactVerdict"],
        [116, "ConversationSummarySearch"],
        [117, "ToolOutputSearch"],
        [118, "RepairStaleTitleRegeneration"],
        [119, "IssueTrackerBindings"],
        [120, "ActiveShellIndexIndexes"],
        [121, "ProjectMemoryCuration"],
        [122, "BackgroundRecoveryIndexes"],
        [123, "TurnStartReadIndexes"],
        [124, "DelegatedTaskReadIndexes"],
        [125, "ThreadItemCounts"],
        [126, "IssueTrackerAdditionalScopes"],
        [127, "ProjectionProjectsTrackedFolders"],
        [128, "TaskFolders"],
        [129, "WorktreePathKeyIndex"],
        [130, "DeferredSlashCommandIndex"],
        [131, "AgentFeedback"],
        [132, "IssueTrackerAccounts"],
        [133, "Workflows"],
        [134, "SupersededRunAttemptIndex"],
        [135, "LayoutCommandApprovals"],
        [136, "WorkflowSkippedRuns"],
        [137, "WorkflowRunIndexes"],
        [138, "WorkflowRunTags"],
        [139, "ForkHistoryMembership"],
        [140, "WorkflowMailSender"],
        [141, "WorkflowPools"],
        [142, "WorkflowRunSubject"],
        [143, "PeerLinkReachabilityErrors"],
        [144, "AgentFeedbackErrorCode"],
        [145, "WorkflowOpenedRunReceipts"],
        [146, "WorkflowRunTagIndex"],
        [147, "PullRequestThreadIndex"],
        [148, "WorkflowRunReferenceLookup"],
        [149, "ScheduledTaskPendingOutcome"],
        [150, "ScheduledRunPromptIndex"],
        [151, "RunRestartContinuationIndex"],
        [152, "PendingSettleScripts"],
        [153, "CleanMessageSearchIndex"],
        [154, "WorkflowRunResultPreviews"],
        [155, "DropCommandReceiptSequenceIndex"],
        [156, "StripStoredToolOutputImageBytes"],
        [157, "RemoveGroupConversations"],
        [158, "RefreshLinkLabelSearchText"],
        [159, "ScheduledTaskGateScript"],
        [160, "DropUnusedNodeAndTurnItemIndexes"],
        [161, "EffectClaimIndex"],
        [162, "ActiveShellIndexDelegatedFrom"],
        [163, "TurnItemFoldPlanningIndexes"],
        [164, "LimitRecoveryWakeIndex"],
        [165, "PendingHandoffIndex"],
        [166, "ThreadWorktreeLookupIndex"],
        [167, "IssueThreadIndex"],
        [168, "ScheduledTaskSendMode"],
        [169, "SubagentResultTransferIndex"],
        [170, "EffectOutboxPruneIndex"],
        [171, "WorkflowStepThreadIndex"],
        [172, "HomeWidgets"],
        [173, "HomeWidgetInlineWorkOutput"],
        [174, "ActiveThreadGroupIndex"],
        [175, "WebhookTaskDueIndex"],
        [176, "GuestShareLookupIndex"],
        [177, "RunUpdatedEventIndex"],
        [178, "WorkflowRunsByWorkflowIndex"],
        [179, "WorkflowExpiryIndexes"],
        [180, "WorkflowRunningStepIndex"],
        [181, "FreshContextRunIndex"],
        [182, "WorkflowRunsParentWaitIndex"],
        [183, "LiveRunForkIndex"],
        [184, "ProjectSettledThreadsIndex"],
        [185, "TimelineHistoryReadIndexes"],
        [186, "LegacyCommandReceiptsIndex"],
        [187, "ThreadMessageCjkSearch"],
        [188, "ProviderThreadNativeIdIndex"],
        [189, "ProviderTurnUsageIndex"],
        [190, "PendingMergeBackTransferIndex"],
        [191, "RemoteDelegatedTaskIndex"],
        [192, "TurnPlanningIndexes"],
        [193, "LiveWindowReadIndexes"],
        [194, "TaskFolderBaseBranch"],
        [195, "DeletedThreadWorktreeIndex"],
        [196, "PullRequestWatchCandidateIndex"],
        [197, "RemoteResultIndex"],
        ...federationManifest,
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(["valid", "gap", "wrong name"] as const)(
    "reconciles only a contiguous, recognized upstream history (%s)",
    (historyKind) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const through of [
          102, 103, 104, 105, 106, 107, 119, 120, 121, 128, 131, 135, 136, 144, 149, 150, 155, 160,
          161, 162, 163, 165, 168, 169, 170, 173,
        ]) {
          const history = upstreamHistory
            .filter(({ id }) => id <= through && (historyKind !== "gap" || id !== 70))
            .map((row) =>
              historyKind === "wrong name" && row.id === through
                ? { ...row, name: "UnknownFork" }
                : row,
            );
          assert.strictEqual(
            checkMigrationHistory(history).reason !== undefined,
            historyKind !== "valid",
          );
        }
        yield* runMigrations({ toMigrationInclusive: 67 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({ "68_ShellStopRequestIndex": ShellStopRequestIndex }),
        });
        yield* sql`
        UPDATE effect_sql_migrations SET created_at = '2026-11-19 00:00:00'
        WHERE migration_id = 68
      `;
        if (historyKind !== "valid") {
          if (historyKind === "gap") {
            yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (70, 'PeerLinks')`;
          } else {
            yield* sql`UPDATE effect_sql_migrations SET name = 'UnknownFork' WHERE migration_id = 68`;
          }
          const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
          assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
          assert.deepStrictEqual(
            yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
            history,
          );
          return;
        }
        yield* runMigrations();
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(
          yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id = 78`,
          [{ created_at: "2026-11-19 00:00:00" }],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    { source: "upstream", through: 149 },
    { source: "upstream", through: 150 },
    { source: "upstream", through: 155 },
    { source: "upstream", through: 160 },
    { source: "upstream", through: 162 },
    { source: "upstream", through: 163 },
    { source: "upstream", through: 168 },
    { source: "upstream", through: 169 },
    { source: "upstream", through: 173 },
    { source: "fork", through: 173 },
    { source: "fork", through: 184 },
    { source: "fork", through: 186 },
    { source: "fork", through: 193 },
  ] as const)(
    "gives a $source database at $through the schema of a new one and keeps its rows on reopen",
    ({ source, through }) =>
      Effect.gen(function* () {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        // Each use is a new connection, as after a restart.
        const openDatabase = <A, E>(use: Effect.Effect<A, E, SqlClient.SqlClient>) =>
          use.pipe(Effect.provide(NodeSqliteClient.layer({ filename: `${directory}/t3.sqlite` })));
        const fresh = yield* runMigrations().pipe(
          Effect.andThen(databaseSchema),
          Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        const { before, receipts } = yield* openDatabase(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            if (source === "upstream") yield* upstreamDatabase(through);
            else {
              yield* runMigrations({ toMigrationInclusive: through });
              yield* sql`INSERT INTO project_knowledge_facts
                (id, project_id, status, revision, content, entities_json, tags_json, kind, trust,
                 retrieval_count, created_at, updated_at, forgotten_at, sources_json, origin_json)
                VALUES ('fact', 'project', 'saved', 1, 'keep this fact', '[]', '[]', 'note', 0.6, 0,
                  '2026-12-01', '2026-12-01', NULL, '[]', '{"kind":"user"}')`;
            }
            yield* seedUserRows;
            return {
              before: yield* userRows,
              receipts: yield* sql<{ readonly name: string; readonly created_at: string }>`
                SELECT name, created_at FROM effect_sql_migrations WHERE migration_id >= 68`,
            };
          }),
        );

        const read = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return {
            schema: yield* databaseSchema,
            rows: yield* userRows,
            anchors: yield* sql`SELECT run_id, model_anchor FROM orchestration_v2_projection_runs`,
            cjk: yield* sql`SELECT message_id FROM orchestration_v2_projection_messages
              WHERE cjk_bigrams IS NOT NULL`,
            buckets: yield* sql`SELECT level, bucket, item_count
              FROM orchestration_v2_projection_turn_item_ordinal_buckets ORDER BY level`,
            history: yield* sql<{
              readonly id: number;
              readonly name: string;
              readonly created_at: string;
            }>`SELECT migration_id AS id, name, created_at FROM effect_sql_migrations ORDER BY id`,
          };
        });
        const upgraded = yield* openDatabase(runMigrations().pipe(Effect.andThen(read)));
        assert.deepStrictEqual(upgraded.schema, fresh);
        assert.deepStrictEqual(upgraded.rows, before);
        assert.deepStrictEqual(upgraded.buckets, [
          { level: 1, bucket: 0, item_count: 1 },
          { level: 2, bucket: 2, item_count: 1 },
        ]);
        assert.deepStrictEqual(
          upgraded.history.map(({ id, name }) => [id, name] as const),
          migrationManifest,
        );
        assert.deepStrictEqual(upgraded.anchors, [{ run_id: "run", model_anchor: 1 }]);
        // Upstream's 163, 187 here, fills this column only for messages stored before it ran.
        assert.deepStrictEqual(
          upgraded.cjk,
          through < (source === "fork" ? 187 : 163) ? [{ message_id: "kept-cjk" }] : [],
        );
        const appliedAt = new Map(upgraded.history.map((row) => [row.name, row.created_at]));
        for (const { name, created_at } of receipts) {
          if (appliedAt.has(name)) assert.strictEqual(appliedAt.get(name), created_at, name);
        }

        const reopened = yield* openDatabase(Effect.all([runMigrations(), read]));
        assert.deepStrictEqual(reopened, [[], upgraded]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("refuses an upstream database newer than the last reconciled migration", () => {
    const next = [...upstreamHistory, { id: 174, name: "NotReconciledYet" }];
    assert.isDefined(checkMigrationHistory(next).reason);
  });

  it.effect.each([121, 128, 143, 159, 173, 184, 186, 193])(
    "appends the new upstream migrations to an existing fork database at %s",
    (through) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: through });
        const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        if (through === 128) {
          yield* sql`DROP INDEX orchestration_v2_projection_messages_deferred_command_idx`;
          yield* sql`
            CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
            ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
            WHERE role = 'user' AND json_extract(payload_json, '$.text') = '/compact'
          `;
        }
        for (const text of ["/compact", "/help", "ordinary prompt"]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages
              (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (${text}, 'thread-1', 'user', 0, '2026-11-22', '2026-11-22',
              ${JSON.stringify({ text })})
          `;
        }
        assert.deepStrictEqual(yield* runMigrations(), [
          ...migrationManifest.filter(([id]) => id > through),
          ...federationManifest,
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id <= ${through} ORDER BY migration_id`,
          history,
        );
        assert.deepStrictEqual(
          yield* sql.unsafe(`
            SELECT message_id FROM orchestration_v2_projection_messages
            INDEXED BY orchestration_v2_projection_messages_deferred_command_idx
            WHERE ${DEFERRED_COMMAND_MESSAGE_CONDITION} ORDER BY message_id
          `),
          [{ message_id: "/compact" }, { message_id: "/help" }],
        );
        assert.lengthOf(
          yield* sql`SELECT name FROM sqlite_master
            WHERE name = 'orchestration_v2_projection_threads_worktree_path_key_idx'`,
          1,
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses unexpected later migrations without modifying their history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (54, 'UnknownFork')`;
      const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        history,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

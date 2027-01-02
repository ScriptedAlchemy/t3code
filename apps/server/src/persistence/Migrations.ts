import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as CliError from "effect/cli/CliError";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";
import {
  federationTable,
  migrationProgram,
  migrationSchemaSql,
  pendingFederationEntries,
  migrationSchemaError,
  type MigrationRow,
} from "./FederationMigrations.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", migrationProgram("core", 1)],
  [2, "OrchestrationCommandReceipts", migrationProgram("core", 2)],
  [3, "CheckpointDiffBlobs", migrationProgram("core", 3)],
  [4, "ProviderSessionRuntime", migrationProgram("core", 4)],
  [5, "Projections", migrationProgram("core", 5)],
  [6, "ProjectionThreadSessionRuntimeModeColumns", migrationProgram("core", 6)],
  [7, "ProjectionThreadMessageAttachments", migrationProgram("core", 7)],
  [8, "ProjectionThreadActivitySequence", migrationProgram("core", 8)],
  [9, "ProviderSessionRuntimeMode", migrationProgram("core", 9)],
  [10, "ProjectionThreadsRuntimeMode", migrationProgram("core", 10)],
  [11, "OrchestrationThreadCreatedRuntimeMode", migrationProgram("core", 11)],
  [12, "ProjectionThreadsInteractionMode", migrationProgram("core", 12)],
  [13, "ProjectionThreadProposedPlans", migrationProgram("core", 13)],
  [14, "ProjectionThreadProposedPlanImplementation", migrationProgram("core", 14)],
  [15, "ProjectionTurnsSourceProposedPlan", migrationProgram("core", 15)],
  [16, "CanonicalizeModelSelections", migrationProgram("core", 16)],
  [17, "ProjectionThreadsArchivedAt", migrationProgram("core", 17)],
  [18, "ProjectionThreadsArchivedAtIndex", migrationProgram("core", 18)],
  [19, "ProjectionSnapshotLookupIndexes", migrationProgram("core", 19)],
  [20, "AuthAccessManagement", migrationProgram("core", 20)],
  [21, "AuthSessionClientMetadata", migrationProgram("core", 21)],
  [22, "AuthSessionLastConnectedAt", migrationProgram("core", 22)],
  [23, "ProjectionThreadShellSummary", migrationProgram("core", 23)],
  [24, "BackfillProjectionThreadShellSummary", migrationProgram("core", 24)],
  [25, "CleanupInvalidProjectionPendingApprovals", migrationProgram("core", 25)],
  [26, "CanonicalizeModelSelectionOptions", migrationProgram("core", 26)],
  [27, "ProviderSessionRuntimeInstanceId", migrationProgram("core", 27)],
  [28, "ProjectionThreadSessionInstanceId", migrationProgram("core", 28)],
  [29, "ProjectionThreadDetailOrderingIndexes", migrationProgram("core", 29)],
  [30, "ProjectionThreadShellArchiveIndexes", migrationProgram("core", 30)],
  [31, "AuthAuthorizationScopes", migrationProgram("core", 31)],
  [32, "AuthPairingProofKeyThumbprint", migrationProgram("core", 32)],
  [33, "ProjectionThreadsSettled", migrationProgram("core", 33)],
  [34, "ProjectionThreadsSnoozed", migrationProgram("core", 34)],
  [35, "ProjectionThreadTitleRegeneration", migrationProgram("core", 35)],
  [36, "ProjectionThreadsPinned", migrationProgram("core", 36)],
  [37, "ProjectionTurnsKeysetIndex", migrationProgram("core", 37)],
  [38, "ProjectionThreadsPinOrderKey", migrationProgram("core", 38)],
  [39, "ProjectionProjectsDefaultThreadEnvMode", migrationProgram("core", 39)],
  [40, "ProjectionProjectFaviconPath", migrationProgram("core", 40)],
  [41, "AuthSessionClientConnection", migrationProgram("core", 41)],
  [42, "ProjectionThreadLinkedPullRequest", migrationProgram("core", 42)],
  [43, "ProjectionThreadsUnsettledAt", migrationProgram("core", 43)],
  [44, "ClearAutomaticProjectModelDefaults", migrationProgram("core", 44)],
  [45, "ProjectionProjectsAutoPull", migrationProgram("core", 45)],
  [46, "RepairAutomaticSettlementTimestamps", migrationProgram("core", 46)],
  [47, "ProjectionProjectIcon", migrationProgram("core", 47)],
  [48, "ProjectionThreadBranchPullRequest", migrationProgram("core", 48)],
  [49, "ProjectionThreadsActiveOrderKey", migrationProgram("core", 49)],
  [50, "ProjectionThreadPullRequests", migrationProgram("core", 50)],
  [51, "ProjectionThreadMessageContext", migrationProgram("core", 51)],
  [52, "ProjectionThreadTitleState", migrationProgram("core", 52)],
  [53, "PullRequestFilesViewed", migrationProgram("core", 53)],
  [54, "ProjectionThreadsAutoSettleDisabledAt", migrationProgram("core", 54)],
  [55, "OrchestrationV2", migrationProgram("core", 55)],
  [56, "RemoveRedundantProjectionIndexes", migrationProgram("core", 56)],
  [57, "ScheduledTaskWebhooks", migrationProgram("core", 57)],
  [58, "WebhookRelayDeliveries", migrationProgram("core", 58)],
  [59, "McpAppModelContext", migrationProgram("core", 59)],
  [60, "ThreadSnapshotWindowIndexes", migrationProgram("core", 60)],
  [61, "PullRequestReviewGuides", migrationProgram("core", 61)],
  [62, "ThreadFailureLookupIndex", migrationProgram("core", 62)],
  [63, "DropUnusedV1Projections", migrationProgram("core", 63)],
  [64, "CanonicalizeThreadPullRequestLinks", migrationProgram("core", 64)],
  [65, "CodexUsageNativeTurnIndex", migrationProgram("core", 65)],
  [66, "RepairClientSettlementTimestamps", migrationProgram("core", 66)],
  [67, "WebhookDedupe", migrationProgram("core", 67)],
  [68, "ProjectKnowledge", migrationProgram("core", 68)],
  [69, "ProjectKnowledgeDeliveries", migrationProgram("core", 69)],
  [70, "ProjectKnowledgeHistory", migrationProgram("core", 70)],
  [71, "ProjectCodeFileHistory", migrationProgram("core", 71)],
  [72, "ProjectKnowledgeAssistedRuns", migrationProgram("core", 72)],
  [73, "ConversationSummaries", migrationProgram("core", 73)],
  [74, "ProjectKnowledgeSearchReceiptExpiry", migrationProgram("core", 74)],
  [75, "ProjectLoomTimeIndexes", migrationProgram("core", 75)],
  [76, "ProjectCodeFileHistoryPages", migrationProgram("core", 76)],
  [77, "ProjectLoomBoundedReads", migrationProgram("core", 77)],
  [78, "ShellStopRequestIndex", migrationProgram("core", 78)],
  [79, "ThreadMessageSearch", migrationProgram("core", 79)],
  [80, "ProjectIntelligenceAndCrossEnvironment", migrationProgram("core", 80)],
  [81, "ProjectKnowledgeMessageDeliveries", migrationProgram("core", 81)],
  [82, "ActiveTurnItemIndexes", migrationProgram("core", 82)],
  [83, "ExcludeAttachmentPlaceholdersFromSearch", migrationProgram("core", 83)],
  [84, "SubagentDeliveryState", migrationProgram("core", 84)],
  [85, "ProjectionProjectsPinArchive", migrationProgram("core", 85)],
  [86, "RepairBooleanSettledOverride", migrationProgram("core", 86)],
  [87, "DropOrchestrationEventCorrelationIndex", migrationProgram("core", 87)],
  [88, "ModelEvaluations", migrationProgram("core", 88)],
  [89, "DelegatedRecoveryIndexes", migrationProgram("core", 89)],
  [90, "ScheduledTaskThreadMode", migrationProgram("core", 90)],
  [91, "DropProjectLoomIndexes", migrationProgram("core", 91)],
  [92, "ProjectKnowledgeSavedLifecycle", migrationProgram("core", 92)],
  [93, "ProjectKnowledgeLearningQueue", migrationProgram("core", 93)],
  [94, "ConversationSummaryPosition", migrationProgram("core", 94)],
  [95, "RetireInferenceRouteInstances", migrationProgram("core", 95)],
  [96, "ProjectKnowledgeViews", migrationProgram("core", 96)],
  [97, "RepairSerializedModelSelectionOptions", migrationProgram("core", 97)],
  [98, "ProjectionMessageSearchText", migrationProgram("core", 98)],
  [99, "TurnItemConversationIndex", migrationProgram("core", 99)],
  [100, "CommandReadIndexes", migrationProgram("core", 100)],
  [101, "LastExecutedRunIndex", migrationProgram("core", 101)],
  [102, "TurnItemCounts", migrationProgram("core", 102)],
  [103, "QueuedTurnInputIndex", migrationProgram("core", 103)],
  [104, "ProjectionProjectsCustomTitle", migrationProgram("core", 104)],
  [105, "TurnItemTypeStatusIndex", migrationProgram("core", 105)],
  [106, "ShellThreadReadIndexes", migrationProgram("core", 106)],
  [107, "AuthConnectDevices", migrationProgram("core", 107)],
  [108, "AuthConnectDeniedRequests", migrationProgram("core", 108)],
  [109, "QueuedTurnInputIndexJsonValid", migrationProgram("core", 109)],
  [110, "ProviderTurnAttemptIndex", migrationProgram("core", 110)],
  [111, "TurnItemMessageOrdinalIndex", migrationProgram("core", 111)],
  [112, "TurnItemInlineWorkOutput", migrationProgram("core", 112)],
  [113, "RepairSubagentGroups", migrationProgram("core", 113)],
  [114, "ProjectKnowledgeRecallIndex", migrationProgram("core", 114)],
  [115, "ProjectKnowledgeFactVerdict", migrationProgram("core", 115)],
  [116, "ConversationSummarySearch", migrationProgram("core", 116)],
  [117, "ToolOutputSearch", migrationProgram("core", 117)],
  [118, "RepairStaleTitleRegeneration", migrationProgram("core", 118)],
  [119, "IssueTrackerBindings", migrationProgram("core", 119)],
  [120, "ActiveShellIndexIndexes", migrationProgram("core", 120)],
  [121, "ProjectMemoryCuration", migrationProgram("core", 121)],
  [122, "BackgroundRecoveryIndexes", migrationProgram("core", 122)],
  [123, "TurnStartReadIndexes", migrationProgram("core", 123)],
  [124, "DelegatedTaskReadIndexes", migrationProgram("core", 124)],
  [125, "ThreadItemCounts", migrationProgram("core", 125)],
  [126, "IssueTrackerAdditionalScopes", migrationProgram("core", 126)],
  [127, "ProjectionProjectsTrackedFolders", migrationProgram("core", 127)],
  [128, "TaskFolders", migrationProgram("core", 128)],
  [129, "WorktreePathKeyIndex", migrationProgram("core", 129)],
  [130, "DeferredSlashCommandIndex", migrationProgram("core", 130)],
  [131, "AgentFeedback", migrationProgram("core", 131)],
  [132, "IssueTrackerAccounts", migrationProgram("core", 132)],
  [133, "Workflows", migrationProgram("core", 133)],
  [134, "SupersededRunAttemptIndex", migrationProgram("core", 134)],
  [135, "LayoutCommandApprovals", migrationProgram("core", 135)],
  [136, "WorkflowSkippedRuns", migrationProgram("core", 136)],
  [137, "WorkflowRunIndexes", migrationProgram("core", 137)],
  [138, "WorkflowRunTags", migrationProgram("core", 138)],
  [139, "ForkHistoryMembership", migrationProgram("core", 139)],
  [140, "WorkflowMailSender", migrationProgram("core", 140)],
  [141, "WorkflowPools", migrationProgram("core", 141)],
  [142, "WorkflowRunSubject", migrationProgram("core", 142)],
  [143, "PeerLinkReachabilityErrors", migrationProgram("core", 143)],
  [144, "AgentFeedbackErrorCode", migrationProgram("core", 144)],
  [145, "WorkflowOpenedRunReceipts", migrationProgram("core", 145)],
  [146, "WorkflowRunTagIndex", migrationProgram("core", 146)],
  [147, "PullRequestThreadIndex", migrationProgram("core", 147)],
  [148, "WorkflowRunReferenceLookup", migrationProgram("core", 148)],
  [149, "ScheduledTaskPendingOutcome", migrationProgram("core", 149)],
  [150, "ScheduledRunPromptIndex", migrationProgram("core", 150)],
  [151, "RunRestartContinuationIndex", migrationProgram("core", 151)],
  [152, "PendingSettleScripts", migrationProgram("core", 152)],
  [153, "CleanMessageSearchIndex", migrationProgram("core", 153)],
  [154, "WorkflowRunResultPreviews", migrationProgram("core", 154)],
  [155, "DropCommandReceiptSequenceIndex", migrationProgram("core", 155)],
  [156, "StripStoredToolOutputImageBytes", migrationProgram("core", 156)],
  [157, "RemoveGroupConversations", migrationProgram("core", 157)],
  [158, "RefreshLinkLabelSearchText", migrationProgram("core", 158)],
  [159, "ScheduledTaskGateScript", migrationProgram("core", 159)],
  [160, "DropUnusedNodeAndTurnItemIndexes", migrationProgram("core", 160)],
  [161, "EffectClaimIndex", migrationProgram("core", 161)],
  [162, "ActiveShellIndexDelegatedFrom", migrationProgram("core", 162)],
  [163, "TurnItemFoldPlanningIndexes", migrationProgram("core", 163)],
  [164, "LimitRecoveryWakeIndex", migrationProgram("core", 164)],
  [165, "PendingHandoffIndex", migrationProgram("core", 165)],
  [166, "ThreadWorktreeLookupIndex", migrationProgram("core", 166)],
  [167, "IssueThreadIndex", migrationProgram("core", 167)],
  [168, "ScheduledTaskSendMode", migrationProgram("core", 168)],
  [169, "SubagentResultTransferIndex", migrationProgram("core", 169)],
  [170, "EffectOutboxPruneIndex", migrationProgram("core", 170)],
  [171, "WorkflowStepThreadIndex", migrationProgram("core", 171)],
  [172, "HomeWidgets", migrationProgram("core", 172)],
  [173, "HomeWidgetInlineWorkOutput", migrationProgram("core", 173)],
  [174, "ActiveThreadGroupIndex", migrationProgram("core", 174)],
  [175, "WebhookTaskDueIndex", migrationProgram("core", 175)],
  [176, "GuestShareLookupIndex", migrationProgram("core", 176)],
  [177, "RunUpdatedEventIndex", migrationProgram("core", 177)],
  [178, "WorkflowRunsByWorkflowIndex", migrationProgram("core", 178)],
  [179, "WorkflowExpiryIndexes", migrationProgram("core", 179)],
  [180, "WorkflowRunningStepIndex", migrationProgram("core", 180)],
  [181, "FreshContextRunIndex", migrationProgram("core", 181)],
  [182, "WorkflowRunsParentWaitIndex", migrationProgram("core", 182)],
  [183, "LiveRunForkIndex", migrationProgram("core", 183)],
  [184, "ProjectSettledThreadsIndex", migrationProgram("core", 184)],
  [185, "TimelineHistoryReadIndexes", migrationProgram("core", 185)],
  [186, "LegacyCommandReceiptsIndex", migrationProgram("core", 186)],
  [187, "ThreadMessageCjkSearch", migrationProgram("core", 187)],
  [188, "ProviderThreadNativeIdIndex", migrationProgram("core", 188)],
  [189, "ProviderTurnUsageIndex", migrationProgram("core", 189)],
  [190, "PendingMergeBackTransferIndex", migrationProgram("core", 190)],
  [191, "RemoteDelegatedTaskIndex", migrationProgram("core", 191)],
  [192, "TurnPlanningIndexes", migrationProgram("core", 192)],
  [193, "LiveWindowReadIndexes", migrationProgram("core", 193)],
  [194, "TaskFolderBaseBranch", migrationProgram("core", 194)],
  [195, "DeletedThreadWorktreeIndex", migrationProgram("core", 195)],
  [196, "PullRequestWatchCandidateIndex", migrationProgram("core", 196)],
  [197, "RemoteResultIndex", migrationProgram("core", 197)],
  [198, "DeletedThreadIndex", migrationProgram("core", 198)],
  [199, "RunProviderInstanceIndex", migrationProgram("core", 199)],
  [200, "WorkflowStepThreadIndexes", migrationProgram("core", 200)],
  [201, "ProviderAutoUpdateReleases", migrationProgram("core", 201)],
  [202, "ScheduledTaskCreatedFrom", migrationProgram("core", 202)],
  [203, "ContextHandoffWindowIndex", migrationProgram("core", 203)],
  [204, "ScopedMessageSearchThreadTriggers", migrationProgram("core", 204)],
  [205, "RefreshEscapeSearchText", migrationProgram("core", 205)],
  [206, "WorkflowStepMessage", migrationProgram("core", 206)],
  [207, "DeletedThreadCleanupClaims", migrationProgram("core", 207)],
  [208, "LatestAuthoredMessageIndex", migrationProgram("core", 208)],
  [209, "FewerEventIndexWrites", migrationProgram("core", 209)],
  [210, "ResumingMessageIndex", migrationProgram("core", 210)],
  [211, "RunningNativeSubagentIndex", migrationProgram("core", 211)],
  [212, "RefreshMultilineInlineCodeSearchText", migrationProgram("core", 212)],
  [213, "LatestCompactionIndex", migrationProgram("core", 213)],
  [214, "SharedSessionSubagentIndexes", migrationProgram("core", 214)],
  [215, "LaunchNotices", migrationProgram("core", 215)],
  [216, "SubagentThreadIndex", migrationProgram("core", 216)],
  [217, "RunInstanceExecutionOrder", migrationProgram("core", 217)],
  [218, "FewerTurnItemIndexes", migrationProgram("core", 218)],
  [219, "ProgressWrites", migrationProgram("core", 219)],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 78, 79, 80, 82, 98, 99, 102, 103, 105, 109, 111, 112, 122, 153, 156, 158, 163,
  173, 177, 185, 187, 189, 192, 205, 208, 209, 210, 212, 213,
]);

// The item and event scans that a sequential read ahead of SQLite speeds up.
const PREFETCHED_MIGRATION_IDS: ReadonlySet<number> = new Set([163, 173, 177, 209]);

// The newest migration that can outlast the fixed 30-minute deadline of older service launchers on
// a large database. Under one, a remote update refuses a large database with it pending. Move this
// to a newer migration that rebuilds indexes over every turn item, event, or message.
export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 163;

// Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
export const migrationPrefetchBytes = (availableBytes: number) => Math.floor(availableBytes * 0.75);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor(migrationPrefetchBytes(available()) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));

const FIRST_DIVERGENT_MIGRATION_ID = 68;
const upstreamMigrationTargets: ReadonlyArray<number | string> = [
  78,
  79,
  "PeerLinks",
  "PeerLinkFence",
  "WaitingLinkRequestIndex",
  82,
  83,
  84,
  85,
  86,
  87,
  89,
  90,
  98,
  99,
  100,
  101,
  102,
  103,
  104,
  105,
  106,
  107,
  108,
  109,
  110,
  111,
  112,
  118,
  119,
  120,
  122,
  123,
  124,
  125,
  126,
  127,
  128,
  129,
  130,
  131,
  132,
  133,
  134,
  135,
  136,
  137,
  138,
  139,
  140,
  141,
  142,
  143,
  144,
  145,
  146,
  147,
  148,
  149,
  150,
  151,
  152,
  153,
  154,
  155,
  156,
  158,
  159,
  160,
  161,
  162,
  163,
  164,
  165,
  166,
  167,
  168,
  169,
  170,
  171,
  172,
  173,
  174,
  175,
  176,
  177,
  178,
  179,
  180,
  181,
  182,
  183,
  184,
  185,
  186,
  187,
  188,
  189,
  190,
  191,
  192,
  193,
  194,
  195,
  196,
  197,
  198,
  199,
  200,
  201,
  202,
  203,
  204,
  205,
  206,
  207,
  208,
  209,
  210,
  211,
  212,
  214,
  215,
  216,
  217,
  218,
  219,
];

function upstreamMigrationReceipts<Receipt extends { readonly id: number; readonly name: string }>(
  recorded: ReadonlyArray<Receipt>,
) {
  const v2 = recorded.filter(({ id }) => id >= FIRST_V2_MIGRATION_ID);
  const byId = new Map(v2.map((row) => [row.id, row]));
  if (byId.get(FIRST_DIVERGENT_MIGRATION_ID)?.name !== "ShellStopRequestIndex") return null;
  const receipts = new Map<number, Receipt>();
  for (let id = FIRST_V2_MIGRATION_ID; id < FIRST_V2_MIGRATION_ID + v2.length; id++) {
    const row = byId.get(id);
    if (row === undefined) return null;
    if (id < FIRST_DIVERGENT_MIGRATION_ID) {
      if (row.name !== manifestNames.get(id)) return null;
      continue;
    }
    const target = upstreamMigrationTargets[id - FIRST_DIVERGENT_MIGRATION_ID];
    if (target === undefined) return null;
    if (typeof target === "string") {
      if (row.name !== target) return null;
    } else {
      if (row.name !== manifestNames.get(target)) return null;
      receipts.set(target, row);
    }
  }
  return receipts;
}

const reconcileUpstreamMigrationHistory = Effect.fn("reconcileUpstreamMigrationHistory")(function* (
  throughId?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return [];
  const upstream = yield* sql`
    SELECT migration_id FROM effect_sql_migrations
    WHERE migration_id = ${FIRST_DIVERGENT_MIGRATION_ID} AND name = 'ShellStopRequestIndex'
  `;
  if (upstream.length === 0) return [];

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const history = yield* sql<{
        readonly id: number;
        readonly name: string;
        readonly createdAt: string;
      }>`SELECT migration_id AS id, name, created_at AS createdAt FROM effect_sql_migrations`;
      const receipts = upstreamMigrationReceipts(history);
      if (receipts === null) return [];
      const latestMappedId = Math.max(...receipts.keys());
      if (throughId !== undefined && throughId < latestMappedId) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: `Reconciling upstream migration history requires running through migration ${latestMappedId}.`,
        });
      }
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= ${FIRST_DIVERGENT_MIGRATION_ID}`;

      const executed: Array<readonly [number, string]> = [];
      for (const [id, name, load] of migrationEntries) {
        if (id < FIRST_DIVERGENT_MIGRATION_ID || id > latestMappedId) continue;
        const receipt = receipts.get(id);
        if (receipt !== undefined && id === 89) {
          yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_subagent_result_idx`;
          yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_runs_delegated_delivery_idx`;
        }
        if (receipt === undefined || id === 89 || id === 98) {
          const { default: replay } = yield* Effect.promise(load);
          yield* replay.pipe(
            Effect.mapError(
              (cause) =>
                new Migrator.MigrationError({
                  kind: "Failed",
                  message: `Upstream migration reconciliation failed at ${id}_${name}.`,
                  cause,
                }),
            ),
          );
          executed.push([id, name]);
        }
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name, created_at)
          VALUES (${id}, ${name}, COALESCE(${receipt?.createdAt ?? null}, CURRENT_TIMESTAMP))
        `;
      }
      return executed;
    }),
  );
});

// Preflight can recognize a published preview by its exact receipts. The corresponding
// transactional reconciliation still verifies its schema before writing.
function knowledgePreview(names: ReadonlyMap<number, string>, latest: number, throughId: number) {
  const matches = (start: number, suffix: readonly (string | undefined)[]) =>
    latest === start + suffix.length - 1 &&
    suffix.every((name, index) => names.get(start + index) === name) &&
    migrationManifest.every(
      ([id, name]) => id < FIRST_V2_MIGRATION_ID || id >= start || names.get(id) === name,
    );
  if (throughId >= 80 && latest >= 79 && latest <= 83) {
    const native = "ProjectKnowledgeNativeDelivery";
    const budget = "ProjectKnowledgeDeliveryBudget";
    const routes = "CrossEnvironmentLaunches";
    if (names.get(79) === native) {
      const stop = names.has(78) ? "ShellStopRequestIndex" : undefined;
      return matches(78, [stop, native, ...(latest === 80 ? [budget] : [])])
        ? ("project" as const)
        : undefined;
    }
    if (matches(80, ["ProjectIntelligenceAndCrossEnvironment"])) return "project" as const;
    const split = [native, budget, "ProjectLoomWindowItems"];
    // Routes could ship independently of any prefix of the memory preview.
    for (let count = 0; count <= split.length; count++) {
      const prefix = split.slice(0, count);
      if (count > 0 && matches(80, prefix)) return "project" as const;
      if (matches(80, [prefix[0], prefix[1], prefix[2], routes])) return "project" as const;
    }
  }
  if (throughId >= 92 && matches(91, ["ProjectKnowledgeSavedLifecycle"])) return "saved" as const;
  if (throughId >= 96 && matches(95, ["ProjectKnowledgeViews"])) return "views" as const;
  if (
    throughId >= 117 &&
    matches(115, ["ConversationSummarySearch", ...(latest === 116 ? ["ToolOutputSearch"] : [])])
  )
    return "search" as const;
  return undefined;
}

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const history =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = Math.max(0, ...history.map(({ id }) => id));
  const names = new Map(history.map(({ id, name }) => [id, name]));
  const reconcile =
    upstreamMigrationReceipts(history) !== null
      ? ("upstream" as const)
      : knowledgePreview(names, latest, throughId);
  if (reconcile !== undefined) {
    return { history, latest, preview: false, reconcile };
  }
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded, reconcile: undefined };
}

/**
 * Callers check the tag of Effect's error, so this extends it. The message says which build to
 * start, so the CLI prints it without a stack trace.
 */
class UnsupportedMigrationHistoryError extends Migrator.MigrationError {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  // One snapshot: another process can commit a migration between the schema and ledger reads.
  // A deferred BEGIN keeps this off the write lock a running server may hold.
  const { schema, recorded, federation } = yield* Effect.gen(function* () {
    const schema = new Map(
      (yield* sql.unsafe<{ readonly name: string; readonly type: string }>(migrationSchemaSql)).map(
        ({ name, type }) => [name, type],
      ),
    );
    const read = (table: string) =>
      schema.get(table) === "table"
        ? sql<MigrationRow>`SELECT migration_id AS id, name FROM ${sql(table)} ORDER BY migration_id`
        : Effect.undefined;
    const recorded = (yield* read("effect_sql_migrations")) ?? [];
    return { schema, recorded, federation: yield* read(federationTable) };
  }).pipe(sql.withTransaction, Effect.provideService(SqlClient.BeginTransaction, "BEGIN"));
  const error = migrationSchemaError(schema, recorded, federation);
  if (error) return yield* error;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new UnsupportedMigrationHistoryError({
      kind: "BadState",
      message: result.reason,
    });
  }
  const divergent = result.history
    .filter(({ id }) => id < FIRST_V2_MIGRATION_ID)
    .flatMap(({ id, name }) => {
      const expected = manifestNames.get(id);
      return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
    });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return {
    latest: result.latest,
    preview: result.preview,
    reconcile: result.reconcile,
    pendingFederation: throughId === undefined ? pendingFederationEntries(federation) : [],
    federationHead: Math.max(0, ...(federation ?? []).map(({ id }) => id)),
  };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

// The migrator only runs ids above the ledger's latest, so an entry added below it is recorded here.
const fillFederationGap = Effect.fn("fillFederationGap")(function* <E>(
  id: number,
  name: string,
  load: () => Promise<{ readonly default: Effect.Effect<void, E, SqlClient.SqlClient> }>,
) {
  const sql = yield* SqlClient.SqlClient;
  const migration = (yield* Effect.promise(load)).default;
  yield* sql
    .withTransaction(
      Effect.andThen(
        sql`INSERT INTO ${sql(federationTable)} (migration_id, name) VALUES (${id}, ${name})`,
        migration,
      ),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new Migrator.MigrationError({
            kind: "Failed",
            message: `Migration "${id}_${name}" failed`,
            cause,
          }),
      ),
    );
  return [[id, name] as const];
});

export interface RunMigrationsOptions {
  /** An explicit target builds a core-only snapshot. Federation runs after the full upgrade. */
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest, preview, reconcile, pendingFederation, federationHead } =
    yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  const hasPending =
    preview ||
    pendingFederation.length > 0 ||
    reconcile !== undefined ||
    latest < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD);
  if (hasPending) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  switch (reconcile) {
    case "upstream":
      executedMigrations.push(...(yield* reconcileUpstreamMigrationHistory(toMigrationInclusive)));
      break;
    case "project": {
      const { reconcileProjectKnowledgePreviewMigration } = yield* Effect.promise(
        () => import("./reconcileProjectKnowledgePreviewMigration.ts"),
      );
      executedMigrations.push(
        ...(yield* reconcileProjectKnowledgePreviewMigration(migrationManifest)),
      );
      break;
    }
    case "saved": {
      const { reconcileSavedKnowledgePreviewMigration } = yield* Effect.promise(
        () => import("./reconcileSavedKnowledgePreviewMigration.ts"),
      );
      executedMigrations.push(
        ...(yield* reconcileSavedKnowledgePreviewMigration(migrationManifest)),
      );
      break;
    }
    case "views": {
      const { reconcileKnowledgeViewsPreviewMigration } = yield* Effect.promise(
        () => import("./reconcileKnowledgeViewsPreviewMigration.ts"),
      );
      executedMigrations.push(
        ...(yield* reconcileKnowledgeViewsPreviewMigration(migrationManifest)),
      );
      break;
    }
    case "search": {
      const { reconcileConversationSearchPreviewMigration } = yield* Effect.promise(
        () => import("./reconcileConversationSearchPreviewMigration.ts"),
      );
      executedMigrations.push(
        ...(yield* reconcileConversationSearchPreviewMigration(migrationManifest)),
      );
      break;
    }
  }
  const latestRecordedId = reconcile
    ? (yield* checkMigrations(toMigrationInclusive)).latest
    : latest;
  const pending = [
    ...migrationEntries
      .filter(([id]) => id > latestRecordedId && id <= (toMigrationInclusive ?? Infinity))
      .map((entry) => ({ entry, table: "effect_sql_migrations" })),
    ...pendingFederation.map((entry) => ({ entry, table: federationTable })),
  ];
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 &&
      pending.some(
        ({ entry: [id], table }) => table !== federationTable && PREFETCHED_MIGRATION_IDS.has(id),
      )
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, { entry, table }] of pending.entries()) {
      const [id, name, load] = entry;
      const step = {
        current: index + 1,
        total: pending.length,
        ...((table !== federationTable && LONG_MIGRATION_IDS.has(id)) || (index === 0 && prefetch)
          ? { long: true }
          : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      const loader: Migrator.Loader<never> = Effect.succeed([[id, name, Effect.promise(load)]]);
      const applied =
        table === federationTable && id < federationHead
          ? yield* fillFederationGap(id, name, load)
          : yield* run({ table, loader });
      if (applied.length === 0) {
        return yield* new Migrator.MigrationError({
          kind: "Locked",
          message: `Could not record ${id}_${name} in ${table}. Retry when no other migration is running.`,
        });
      }
      executedMigrations.push(...applied);
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});

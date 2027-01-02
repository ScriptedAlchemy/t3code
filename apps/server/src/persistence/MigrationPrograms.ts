import m001 from "./Migrations/001_OrchestrationEvents.ts";
import m002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import m003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import m004 from "./Migrations/004_ProviderSessionRuntime.ts";
import m005 from "./Migrations/005_Projections.ts";
import m006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import m007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import m008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import m009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import m010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import m011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import m012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import m013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import m014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import m015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import m016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import m017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import m018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import m019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import m020 from "./Migrations/020_AuthAccessManagement.ts";
import m021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import m022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import m023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import m024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import m025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import m026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import m027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import m028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import m029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import m030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import m031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import m032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import m033 from "./Migrations/033_ProjectionThreadsSettled.ts";
import m034 from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import m035 from "./Migrations/035_ProjectionThreadTitleRegeneration.ts";
import m036 from "./Migrations/036_ProjectionThreadsPinned.ts";
import m037 from "./Migrations/037_ProjectionTurnsKeysetIndex.ts";
import m038 from "./Migrations/038_ProjectionThreadsPinOrderKey.ts";
import m039 from "./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts";
import m040 from "./Migrations/040_ProjectionProjectFaviconPath.ts";
import m041 from "./Migrations/041_AuthSessionClientConnection.ts";
import m042 from "./Migrations/042_ProjectionThreadLinkedPullRequest.ts";
import m043 from "./Migrations/043_ProjectionThreadsUnsettledAt.ts";
import m044 from "./Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import m045 from "./Migrations/045_ProjectionProjectsAutoPull.ts";
import m046 from "./Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import m047 from "./Migrations/047_ProjectionProjectIcon.ts";
import m048 from "./Migrations/048_ProjectionThreadBranchPullRequest.ts";
import m049 from "./Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import m050 from "./Migrations/050_ProjectionThreadPullRequests.ts";
import m051 from "./Migrations/051_ProjectionThreadMessageContext.ts";
import m052 from "./Migrations/052_ProjectionThreadTitleState.ts";
import m053 from "./Migrations/053_PullRequestFilesViewed.ts";
import m054 from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import m055 from "./Migrations/055_OrchestrationV2.ts";
import m056 from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import m057 from "./Migrations/057_ScheduledTaskWebhooks.ts";
import m058 from "./Migrations/058_WebhookRelayDeliveries.ts";
import m059 from "./Migrations/059_McpAppModelContext.ts";
import m060 from "./Migrations/060_ThreadSnapshotWindowIndexes.ts";
import m061 from "./Migrations/061_PullRequestReviewGuides.ts";
import m062 from "./Migrations/062_ThreadFailureLookupIndex.ts";
import m063 from "./Migrations/063_DropUnusedV1Projections.ts";
import m064 from "./Migrations/064_CanonicalizeThreadPullRequestLinks.ts";
import m065 from "./Migrations/065_CodexUsageNativeTurnIndex.ts";
import m066 from "./Migrations/066_RepairClientSettlementTimestamps.ts";
import m067 from "./Migrations/067_WebhookDedupe.ts";
import m068 from "./Migrations/068_ProjectKnowledge.ts";
import m069 from "./Migrations/069_ProjectKnowledgeDeliveries.ts";
import m070 from "./Migrations/070_ProjectKnowledgeHistory.ts";
import m071 from "./Migrations/071_ProjectCodeFileHistory.ts";
import m072 from "./Migrations/072_ProjectKnowledgeAssistedRuns.ts";
import m073 from "./Migrations/073_ConversationSummaries.ts";
import m074 from "./Migrations/074_ProjectKnowledgeSearchReceiptExpiry.ts";
import m075 from "./Migrations/075_ProjectLoomTimeIndexes.ts";
import m076 from "./Migrations/076_ProjectCodeFileHistoryPages.ts";
import m077 from "./Migrations/077_ProjectLoomBoundedReads.ts";
import m078 from "./Migrations/078_ShellStopRequestIndex.ts";
import m079 from "./Migrations/079_ThreadMessageSearch.ts";
import m080 from "./Migrations/080_ProjectIntelligenceAndCrossEnvironment.ts";
import m081 from "./Migrations/081_ProjectKnowledgeMessageDeliveries.ts";
import m082 from "./Migrations/082_ActiveTurnItemIndexes.ts";
import m083 from "./Migrations/083_ExcludeAttachmentPlaceholdersFromSearch.ts";
import m084 from "./Migrations/084_SubagentDeliveryState.ts";
import m085 from "./Migrations/085_ProjectionProjectsPinArchive.ts";
import m086 from "./Migrations/086_RepairBooleanSettledOverride.ts";
import m087 from "./Migrations/087_DropOrchestrationEventCorrelationIndex.ts";
import m088 from "./Migrations/088_ModelEvaluations.ts";
import m089 from "./Migrations/089_DelegatedRecoveryIndexes.ts";
import m090 from "./Migrations/090_ScheduledTaskThreadMode.ts";
import m091 from "./Migrations/091_DropProjectLoomIndexes.ts";
import m092 from "./Migrations/092_ProjectKnowledgeSavedLifecycle.ts";
import m093 from "./Migrations/093_ProjectKnowledgeLearningQueue.ts";
import m094 from "./Migrations/094_ConversationSummaryPosition.ts";
import m095 from "./Migrations/095_RetireInferenceRouteInstances.ts";
import m096 from "./Migrations/096_ProjectKnowledgeViews.ts";
import m097 from "./Migrations/097_RepairSerializedModelSelectionOptions.ts";
import m098 from "./Migrations/098_ProjectionMessageSearchText.ts";
import m099 from "./Migrations/099_TurnItemConversationIndex.ts";
import m100 from "./Migrations/100_CommandReadIndexes.ts";
import m101 from "./Migrations/101_LastExecutedRunIndex.ts";
import m102 from "./Migrations/102_TurnItemCounts.ts";
import m103 from "./Migrations/103_QueuedTurnInputIndex.ts";
import m104 from "./Migrations/104_ProjectionProjectsCustomTitle.ts";
import m105 from "./Migrations/105_TurnItemTypeStatusIndex.ts";
import m106 from "./Migrations/106_ShellThreadReadIndexes.ts";
import m107 from "./Migrations/107_AuthConnectDevices.ts";
import m108 from "./Migrations/108_AuthConnectDeniedRequests.ts";
import m109 from "./Migrations/109_QueuedTurnInputIndexJsonValid.ts";
import m110 from "./Migrations/110_ProviderTurnAttemptIndex.ts";
import m111 from "./Migrations/111_TurnItemMessageOrdinalIndex.ts";
import m112 from "./Migrations/112_TurnItemInlineWorkOutput.ts";
import m113 from "./Migrations/113_RepairSubagentGroups.ts";
import m114 from "./Migrations/114_ProjectKnowledgeRecallIndex.ts";
import m115 from "./Migrations/115_ProjectKnowledgeFactVerdict.ts";
import m116 from "./Migrations/116_ConversationSummarySearch.ts";
import m117 from "./Migrations/117_ToolOutputSearch.ts";
import m118 from "./Migrations/118_RepairStaleTitleRegeneration.ts";
import m119 from "./Migrations/119_IssueTrackerBindings.ts";
import m120 from "./Migrations/120_ActiveShellIndexIndexes.ts";
import m121 from "./Migrations/121_ProjectMemoryCuration.ts";
import m122 from "./Migrations/122_BackgroundRecoveryIndexes.ts";
import m123 from "./Migrations/123_TurnStartReadIndexes.ts";
import m124 from "./Migrations/124_DelegatedTaskReadIndexes.ts";
import m125 from "./Migrations/125_ThreadItemCounts.ts";
import m126 from "./Migrations/126_IssueTrackerAdditionalScopes.ts";
import m127 from "./Migrations/127_ProjectionProjectsTrackedFolders.ts";
import m128 from "./Migrations/128_TaskFolders.ts";
import m129 from "./Migrations/129_WorktreePathKeyIndex.ts";
import m130 from "./Migrations/130_DeferredSlashCommandIndex.ts";
import m131 from "./Migrations/131_AgentFeedback.ts";
import m132 from "./Migrations/132_IssueTrackerAccounts.ts";
import m133 from "./Migrations/133_Workflows.ts";
import m134 from "./Migrations/134_SupersededRunAttemptIndex.ts";
import m135 from "./Migrations/135_LayoutCommandApprovals.ts";
import m136 from "./Migrations/136_WorkflowSkippedRuns.ts";
import m137 from "./Migrations/137_WorkflowRunIndexes.ts";
import m138 from "./Migrations/138_WorkflowRunTags.ts";
import m139 from "./Migrations/139_ForkHistoryMembership.ts";
import m140 from "./Migrations/140_WorkflowMailSender.ts";
import m141 from "./Migrations/141_WorkflowPools.ts";
import m142 from "./Migrations/142_WorkflowRunSubject.ts";
import m143 from "./Migrations/143_PeerLinkReachabilityErrors.ts";
import m144 from "./Migrations/144_AgentFeedbackErrorCode.ts";
import m145 from "./Migrations/145_WorkflowOpenedRunReceipts.ts";
import m146 from "./Migrations/146_WorkflowRunTagIndex.ts";
import m147 from "./Migrations/147_PullRequestThreadIndex.ts";
import m148 from "./Migrations/148_WorkflowRunReferenceLookup.ts";
import m149 from "./Migrations/149_ScheduledTaskPendingOutcome.ts";
import m150 from "./Migrations/150_ScheduledRunPromptIndex.ts";
import m151 from "./Migrations/151_RunRestartContinuationIndex.ts";
import m152 from "./Migrations/152_PendingSettleScripts.ts";
import m153 from "./Migrations/153_CleanMessageSearchIndex.ts";
import m154 from "./Migrations/154_WorkflowRunResultPreviews.ts";
import m155 from "./Migrations/155_DropCommandReceiptSequenceIndex.ts";
import m156 from "./Migrations/156_StripStoredToolOutputImageBytes.ts";
import m157 from "./Migrations/157_RemoveGroupConversations.ts";
import m158 from "./Migrations/158_RefreshLinkLabelSearchText.ts";
import m159 from "./Migrations/159_ScheduledTaskGateScript.ts";
import m160 from "./Migrations/160_DropUnusedNodeAndTurnItemIndexes.ts";
import m161 from "./Migrations/161_EffectClaimIndex.ts";
import m162 from "./Migrations/162_ActiveShellIndexDelegatedFrom.ts";
import m163 from "./Migrations/163_TurnItemFoldPlanningIndexes.ts";
import m164 from "./Migrations/164_LimitRecoveryWakeIndex.ts";
import m165 from "./Migrations/165_PendingHandoffIndex.ts";
import m166 from "./Migrations/166_ThreadWorktreeLookupIndex.ts";
import m167 from "./Migrations/167_IssueThreadIndex.ts";
import m168 from "./Migrations/168_ScheduledTaskSendMode.ts";
import m169 from "./Migrations/169_SubagentResultTransferIndex.ts";
import m170 from "./Migrations/170_EffectOutboxPruneIndex.ts";
import m171 from "./Migrations/171_WorkflowStepThreadIndex.ts";
import m172 from "./Migrations/172_HomeWidgets.ts";
import m173 from "./Migrations/173_HomeWidgetInlineWorkOutput.ts";
import m174 from "./Migrations/174_ActiveThreadGroupIndex.ts";
import m175 from "./Migrations/175_WebhookTaskDueIndex.ts";
import m176 from "./Migrations/176_GuestShareLookupIndex.ts";
import m177 from "./Migrations/177_RunUpdatedEventIndex.ts";
import m178 from "./Migrations/178_WorkflowRunsByWorkflowIndex.ts";
import m179 from "./Migrations/179_WorkflowExpiryIndexes.ts";
import m180 from "./Migrations/180_WorkflowRunningStepIndex.ts";
import m181 from "./Migrations/181_FreshContextRunIndex.ts";
import m182 from "./Migrations/182_WorkflowRunsParentWaitIndex.ts";
import m183 from "./Migrations/183_LiveRunForkIndex.ts";
import m184 from "./Migrations/184_ProjectSettledThreadsIndex.ts";
import m185 from "./Migrations/185_TimelineHistoryReadIndexes.ts";
import m186 from "./Migrations/186_LegacyCommandReceiptsIndex.ts";
import m187 from "./Migrations/187_ThreadMessageCjkSearch.ts";
import m188 from "./Migrations/188_ProviderThreadNativeIdIndex.ts";
import m189 from "./Migrations/189_ProviderTurnUsageIndex.ts";
import m190 from "./Migrations/190_PendingMergeBackTransferIndex.ts";
import m191 from "./Migrations/191_RemoteDelegatedTaskIndex.ts";
import m192 from "./Migrations/192_TurnPlanningIndexes.ts";
import m193 from "./Migrations/193_LiveWindowReadIndexes.ts";
import m194 from "./Migrations/194_TaskFolderBaseBranch.ts";
import m195 from "./Migrations/195_DeletedThreadWorktreeIndex.ts";
import m196 from "./Migrations/196_PullRequestWatchCandidateIndex.ts";
import m197 from "./Migrations/197_RemoteResultIndex.ts";
import m198 from "./Migrations/198_DeletedThreadIndex.ts";
import m199 from "./Migrations/199_RunProviderInstanceIndex.ts";
import m200 from "./Migrations/200_WorkflowStepThreadIndexes.ts";
import m201 from "./Migrations/201_ProviderAutoUpdateReleases.ts";
import m202 from "./Migrations/202_ScheduledTaskCreatedFrom.ts";
import m203 from "./Migrations/203_ContextHandoffWindowIndex.ts";
import m204 from "./Migrations/204_ScopedMessageSearchThreadTriggers.ts";
import m205 from "./Migrations/205_RefreshEscapeSearchText.ts";
import m206 from "./Migrations/206_WorkflowStepMessage.ts";
import m207 from "./Migrations/207_DeletedThreadCleanupClaims.ts";
import m208 from "./Migrations/208_LatestAuthoredMessageIndex.ts";
import m209 from "./Migrations/209_FewerEventIndexWrites.ts";
import m210 from "./Migrations/210_ResumingMessageIndex.ts";
import m211 from "./Migrations/211_RunningNativeSubagentIndex.ts";
import m212 from "./Migrations/212_RefreshMultilineInlineCodeSearchText.ts";
import m213 from "./Migrations/213_LatestCompactionIndex.ts";
import m214 from "./Migrations/214_SharedSessionSubagentIndexes.ts";
import m215 from "./Migrations/215_LaunchNotices.ts";
import m216 from "./Migrations/216_SubagentThreadIndex.ts";
import m217 from "./Migrations/217_RunInstanceExecutionOrder.ts";
import m218 from "./Migrations/218_FewerTurnItemIndexes.ts";
import m219 from "./Migrations/219_ProgressWrites.ts";
import f134 from "./FederationMigrations/134_FeaturePluginState.ts";
import f135 from "./FederationMigrations/135_FeatureDomainTransactions.ts";
import f136 from "./FederationMigrations/136_FeatureFinalizationContributions.ts";
import f137 from "./FederationMigrations/137_FeatureContextDeliveries.ts";
import f138 from "./FederationMigrations/138_ThreadPolicyBindings.ts";
import f139 from "./FederationMigrations/139_ThreadPolicyCommands.ts";
import f140 from "./FederationMigrations/140_ThreadPolicyContinuations.ts";
import f141 from "./FederationMigrations/141_ThreadPolicyWorkKeys.ts";
import f142 from "./FederationMigrations/142_ThreadPolicyApprovals.ts";
import f143 from "./FederationMigrations/143_FeatureContextHistory.ts";
import f144 from "./FederationMigrations/144_FeatureTaskScheduling.ts";
import f145 from "./FederationMigrations/145_FeatureDomainMigrations.ts";
import f146 from "./FederationMigrations/146_ThreadRoutingCoordinators.ts";
import f147 from "./FederationMigrations/147_FeatureProjectCollections.ts";
import f148 from "./FederationMigrations/148_ThreadProjectEvidenceIndex.ts";
import f149 from "./FederationMigrations/149_ExecutionEvidenceIndexes.ts";
import f150 from "./FederationMigrations/150_ExecutionEvidenceOwners.ts";
import f151 from "./FederationMigrations/151_ProviderThreadMetadata.ts";
import f152 from "./FederationMigrations/152_IsolateSubagentPromptAnchors.ts";
import f153 from "./FederationMigrations/153_FeatureProviderDispatches.ts";
import f155 from "./FederationMigrations/155_RestoreProviderMetadataRevisions.ts";
import f156 from "./FederationMigrations/156_TurnItemEvidenceRevisions.ts";
import f157 from "./FederationMigrations/157_AttachmentRemovals.ts";
import f158 from "./FederationMigrations/158_ThreadPolicyStopExceptions.ts";
import f159 from "./FederationMigrations/159_RestoreThreadPolicySummaries.ts";
import f160 from "./FederationMigrations/160_EffectClaimId.ts";
import f161 from "./FederationMigrations/161_ProgressChanges.ts";

export const core = new Map([
  [1, m001],
  [2, m002],
  [3, m003],
  [4, m004],
  [5, m005],
  [6, m006],
  [7, m007],
  [8, m008],
  [9, m009],
  [10, m010],
  [11, m011],
  [12, m012],
  [13, m013],
  [14, m014],
  [15, m015],
  [16, m016],
  [17, m017],
  [18, m018],
  [19, m019],
  [20, m020],
  [21, m021],
  [22, m022],
  [23, m023],
  [24, m024],
  [25, m025],
  [26, m026],
  [27, m027],
  [28, m028],
  [29, m029],
  [30, m030],
  [31, m031],
  [32, m032],
  [33, m033],
  [34, m034],
  [35, m035],
  [36, m036],
  [37, m037],
  [38, m038],
  [39, m039],
  [40, m040],
  [41, m041],
  [42, m042],
  [43, m043],
  [44, m044],
  [45, m045],
  [46, m046],
  [47, m047],
  [48, m048],
  [49, m049],
  [50, m050],
  [51, m051],
  [52, m052],
  [53, m053],
  [54, m054],
  [55, m055],
  [56, m056],
  [57, m057],
  [58, m058],
  [59, m059],
  [60, m060],
  [61, m061],
  [62, m062],
  [63, m063],
  [64, m064],
  [65, m065],
  [66, m066],
  [67, m067],
  [68, m068],
  [69, m069],
  [70, m070],
  [71, m071],
  [72, m072],
  [73, m073],
  [74, m074],
  [75, m075],
  [76, m076],
  [77, m077],
  [78, m078],
  [79, m079],
  [80, m080],
  [81, m081],
  [82, m082],
  [83, m083],
  [84, m084],
  [85, m085],
  [86, m086],
  [87, m087],
  [88, m088],
  [89, m089],
  [90, m090],
  [91, m091],
  [92, m092],
  [93, m093],
  [94, m094],
  [95, m095],
  [96, m096],
  [97, m097],
  [98, m098],
  [99, m099],
  [100, m100],
  [101, m101],
  [102, m102],
  [103, m103],
  [104, m104],
  [105, m105],
  [106, m106],
  [107, m107],
  [108, m108],
  [109, m109],
  [110, m110],
  [111, m111],
  [112, m112],
  [113, m113],
  [114, m114],
  [115, m115],
  [116, m116],
  [117, m117],
  [118, m118],
  [119, m119],
  [120, m120],
  [121, m121],
  [122, m122],
  [123, m123],
  [124, m124],
  [125, m125],
  [126, m126],
  [127, m127],
  [128, m128],
  [129, m129],
  [130, m130],
  [131, m131],
  [132, m132],
  [133, m133],
  [134, m134],
  [135, m135],
  [136, m136],
  [137, m137],
  [138, m138],
  [139, m139],
  [140, m140],
  [141, m141],
  [142, m142],
  [143, m143],
  [144, m144],
  [145, m145],
  [146, m146],
  [147, m147],
  [148, m148],
  [149, m149],
  [150, m150],
  [151, m151],
  [152, m152],
  [153, m153],
  [154, m154],
  [155, m155],
  [156, m156],
  [157, m157],
  [158, m158],
  [159, m159],
  [160, m160],
  [161, m161],
  [162, m162],
  [163, m163],
  [164, m164],
  [165, m165],
  [166, m166],
  [167, m167],
  [168, m168],
  [169, m169],
  [170, m170],
  [171, m171],
  [172, m172],
  [173, m173],
  [174, m174],
  [175, m175],
  [176, m176],
  [177, m177],
  [178, m178],
  [179, m179],
  [180, m180],
  [181, m181],
  [182, m182],
  [183, m183],
  [184, m184],
  [185, m185],
  [186, m186],
  [187, m187],
  [188, m188],
  [189, m189],
  [190, m190],
  [191, m191],
  [192, m192],
  [193, m193],
  [194, m194],
  [195, m195],
  [196, m196],
  [197, m197],
  [198, m198],
  [199, m199],
  [200, m200],
  [201, m201],
  [202, m202],
  [203, m203],
  [204, m204],
  [205, m205],
  [206, m206],
  [207, m207],
  [208, m208],
  [209, m209],
  [210, m210],
  [211, m211],
  [212, m212],
  [213, m213],
  [214, m214],
  [215, m215],
  [216, m216],
  [217, m217],
  [218, m218],
  [219, m219],
]);

export const federation = new Map([
  [134, f134],
  [135, f135],
  [136, f136],
  [137, f137],
  [138, f138],
  [139, f139],
  [140, f140],
  [141, f141],
  [142, f142],
  [143, f143],
  [144, f144],
  [145, f145],
  [146, f146],
  [147, f147],
  [148, f148],
  [149, f149],
  [150, f150],
  [151, f151],
  [152, f152],
  [153, f153],
  [155, f155],
  [156, f156],
  [157, f157],
  [158, f158],
  [159, f159],
  [160, f160],
  [161, f161],
]);

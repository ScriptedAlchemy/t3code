import Migration0134 from "./FederationMigrations/134_FeaturePluginState.ts";
import Migration0135 from "./FederationMigrations/135_FeatureDomainTransactions.ts";
import Migration0136 from "./FederationMigrations/136_FeatureFinalizationContributions.ts";
import Migration0137 from "./FederationMigrations/137_FeatureContextDeliveries.ts";
import Migration0138 from "./FederationMigrations/138_ThreadPolicyBindings.ts";
import Migration0139 from "./FederationMigrations/139_ThreadPolicyCommands.ts";
import Migration0140 from "./FederationMigrations/140_ThreadPolicyContinuations.ts";
import Migration0141 from "./FederationMigrations/141_ThreadPolicyWorkKeys.ts";
import Migration0142 from "./FederationMigrations/142_ThreadPolicyApprovals.ts";
import Migration0143 from "./FederationMigrations/143_FeatureContextHistory.ts";
import Migration0144 from "./FederationMigrations/144_FeatureTaskScheduling.ts";
import Migration0145 from "./FederationMigrations/145_FeatureDomainMigrations.ts";
import Migration0146 from "./FederationMigrations/146_ThreadRoutingCoordinators.ts";
import Migration0147 from "./FederationMigrations/147_FeatureProjectCollections.ts";
import Migration0148 from "./FederationMigrations/148_ThreadProjectEvidenceIndex.ts";
import Migration0149 from "./FederationMigrations/149_ExecutionEvidenceIndexes.ts";
import Migration0150 from "./FederationMigrations/150_ExecutionEvidenceOwners.ts";
import Migration0151 from "./FederationMigrations/151_ProviderThreadMetadata.ts";
import Migration0152 from "./FederationMigrations/152_IsolateSubagentPromptAnchors.ts";
import Migration0153 from "./FederationMigrations/153_FeatureProviderDispatches.ts";
import Migration0155 from "./FederationMigrations/155_RestoreProviderMetadataRevisions.ts";

export const federationMigrationEntries = [
  [134, "FeaturePluginState", Migration0134],
  [135, "FeatureDomainTransactions", Migration0135],
  [136, "FeatureFinalizationContributions", Migration0136],
  [137, "FeatureContextDeliveries", Migration0137],
  [138, "ThreadPolicyBindings", Migration0138],
  [139, "ThreadPolicyCommands", Migration0139],
  [140, "ThreadPolicyContinuations", Migration0140],
  [141, "ThreadPolicyWorkKeys", Migration0141],
  [142, "ThreadPolicyApprovals", Migration0142],
  [143, "FeatureContextHistory", Migration0143],
  [144, "FeatureTaskScheduling", Migration0144],
  [145, "FeatureDomainMigrations", Migration0145],
  [146, "ThreadRoutingCoordinators", Migration0146],
  [147, "FeatureProjectCollections", Migration0147],
  [148, "ThreadProjectEvidenceIndex", Migration0148],
  [149, "ExecutionEvidenceIndexes", Migration0149],
  [150, "ExecutionEvidenceOwners", Migration0150],
  [151, "ProviderThreadMetadata", Migration0151],
  [152, "IsolateSubagentPromptAnchors", Migration0152],
  [153, "FeatureProviderDispatches", Migration0153],
  [155, "RestoreProviderMetadataRevisions", Migration0155],
] as const;

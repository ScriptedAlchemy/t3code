import * as Migrator from "effect/sql/Migrator";

export const federationEntries = [
  [
    134,
    "FeaturePluginState",
    () => import("./FederationMigrations/134_FeaturePluginState.ts"),
    ["plugin_feature_state", "plugin_feature_state_migrations", "plugin_feature_state_adoptions"],
  ],
  [
    135,
    "FeatureDomainTransactions",
    () => import("./FederationMigrations/135_FeatureDomainTransactions.ts"),
    [
      "plugin_domain_namespaces",
      "plugin_domain_task_definitions",
      "plugin_domain_aggregates",
      "plugin_domain_commands",
      "plugin_domain_events",
      "plugin_domain_relations",
      "plugin_domain_core_revisions",
    ],
  ],
  [
    136,
    "FeatureFinalizationContributions",
    () => import("./FederationMigrations/136_FeatureFinalizationContributions.ts"),
    ["plugin_finalization_definitions", "plugin_finalization_receipts"],
  ],
  [
    137,
    "FeatureContextDeliveries",
    () => import("./FederationMigrations/137_FeatureContextDeliveries.ts"),
    ["plugin_context_deliveries"],
  ],
  [
    138,
    "ThreadPolicyBindings",
    () => import("./FederationMigrations/138_ThreadPolicyBindings.ts"),
    ["orchestration_v2_thread_policy_history"],
  ],
  [
    139,
    "ThreadPolicyCommands",
    () => import("./FederationMigrations/139_ThreadPolicyCommands.ts"),
    ["orchestration_v2_thread_policy_commands"],
  ],
  [
    140,
    "ThreadPolicyContinuations",
    () => import("./FederationMigrations/140_ThreadPolicyContinuations.ts"),
    [
      "plugin_thread_policy_continuation_definitions",
      "plugin_thread_policy_observations",
      "plugin_thread_policy_stop_fences",
    ],
  ],
  [
    141,
    "ThreadPolicyWorkKeys",
    () => import("./FederationMigrations/141_ThreadPolicyWorkKeys.ts"),
    ["plugin_thread_policy_work_keys"],
  ],
  [
    142,
    "ThreadPolicyApprovals",
    () => import("./FederationMigrations/142_ThreadPolicyApprovals.ts"),
    ["plugin_thread_policy_approvals", "plugin_thread_policy_approval_receipts"],
  ],
  [
    143,
    "FeatureContextHistory",
    () => import("./FederationMigrations/143_FeatureContextHistory.ts"),
    [
      "plugin_context_native_sessions",
      "plugin_context_native_boundaries",
      "plugin_context_history",
      "plugin_context_sources",
      "plugin_context_source_tombstones",
      "plugin_context_erased_threads",
      "plugin_context_history_epoch",
    ],
  ],
  [
    144,
    "FeatureTaskScheduling",
    () => import("./FederationMigrations/144_FeatureTaskScheduling.ts"),
    [],
    ["plugin_task_coalescing", "plugin_task_resource_capacity"],
  ],
  [
    145,
    "FeatureDomainMigrations",
    () => import("./FederationMigrations/145_FeatureDomainMigrations.ts"),
    ["plugin_domain_migrations"],
  ],
  [
    146,
    "ThreadRoutingCoordinators",
    () => import("./FederationMigrations/146_ThreadRoutingCoordinators.ts"),
    [],
    ["orchestration_v2_routing_coordinator_child"],
  ],
  [
    147,
    "FeatureProjectCollections",
    () => import("./FederationMigrations/147_FeatureProjectCollections.ts"),
    ["plugin_project_collections", "plugin_project_records", "plugin_project_commits"],
  ],
  [
    148,
    "ThreadProjectEvidenceIndex",
    () => import("./FederationMigrations/148_ThreadProjectEvidenceIndex.ts"),
    [],
    [
      "idx_orchestration_events_thread_project_evidence",
      "idx_orchestration_events_thread_pr_evidence",
    ],
  ],
  [
    149,
    "ExecutionEvidenceIndexes",
    () => import("./FederationMigrations/149_ExecutionEvidenceIndexes.ts"),
    [],
    [
      "orchestration_v2_projection_runs_evidence_active_idx",
      "orchestration_v2_projection_nodes_evidence_active_idx",
      "orchestration_v2_projection_subagents_evidence_active_idx",
      "orchestration_v2_projection_runtime_requests_evidence_active_idx",
    ],
  ],
  [
    150,
    "ExecutionEvidenceOwners",
    () => import("./FederationMigrations/150_ExecutionEvidenceOwners.ts"),
    ["orchestration_v2_execution_evidence_changes"],
  ],
  [
    151,
    "ProviderThreadMetadata",
    () => import("./FederationMigrations/151_ProviderThreadMetadata.ts"),
    [],
    ["orchestration_v2_thread_metadata_sequence_idx"],
  ],
  [
    152,
    "IsolateSubagentPromptAnchors",
    () => import("./FederationMigrations/152_IsolateSubagentPromptAnchors.ts"),
    [],
  ],
  [
    153,
    "FeatureProviderDispatches",
    () => import("./FederationMigrations/153_FeatureProviderDispatches.ts"),
    ["t3_feature_provider_dispatches"],
  ],
  [
    155,
    "RestoreProviderMetadataRevisions",
    () => import("./FederationMigrations/155_RestoreProviderMetadataRevisions.ts"),
    [],
    ["orchestration_v2_active_provider_selection_idx"],
  ],
  [
    156,
    "TurnItemEvidenceRevisions",
    () => import("./FederationMigrations/156_TurnItemEvidenceRevisions.ts"),
    [],
  ],
  [
    157,
    "AttachmentRemovals",
    () => import("./FederationMigrations/157_AttachmentRemovals.ts"),
    ["orchestration_v2_attachment_removals"],
    ["orchestration_v2_projection_messages_files_idx"],
  ],
  [
    158,
    "ThreadPolicyStopExceptions",
    () => import("./FederationMigrations/158_ThreadPolicyStopExceptions.ts"),
    ["plugin_thread_policy_stop_exceptions"],
  ],
] as const;

export const federationManifest = federationEntries.map(([id, name]) => [id, name] as const);
export const federationTable = "federation_sql_migrations";

export type MigrationRow = { readonly id: number; readonly name: string };

/** Entries the ledger has not recorded, including ones added below an id it already recorded. */
export const pendingFederationEntries = (federation: ReadonlyArray<MigrationRow> | undefined) => {
  const recorded = new Set(federation?.map(({ id }) => id));
  return federationEntries.filter(([id]) => !recorded.has(id));
};

// Preflight and startup must recognize the same schema, including names SQLite matches case-insensitively.
export const migrationSchemaSql = `SELECT lower(name) AS name, type FROM sqlite_schema
  WHERE type IN ('table', 'view', 'index')`;

export function migrationSchemaError(
  schema: ReadonlyMap<string, string>,
  core: ReadonlyArray<MigrationRow>,
  federation: ReadonlyArray<MigrationRow> | undefined,
) {
  const badState = (message: string) => new Migrator.MigrationError({ kind: "BadState", message });
  for (const ledger of ["effect_sql_migrations", federationTable]) {
    if (schema.has(ledger) && schema.get(ledger) !== "table") {
      return badState(`Expected a migration table at ${ledger}.`);
    }
  }
  if (
    !core.length &&
    [...schema.keys()].some((name) => /^(orchestration_|projection_)/.test(name))
  ) {
    return badState("This database has an orchestration schema without a migration history.");
  }
  if (new Set(core.map(({ id }) => id)).size !== core.length) {
    return badState("Duplicate migration id in effect_sql_migrations.");
  }
  // The upstream pilot started a separate ledger at 134. A mixed history cannot
  // be split here without reassigning ids already used by this fork.
  const base = core.find(({ id }) => id === 134);
  if (base?.name === "FeaturePluginState") {
    return badState(
      "Unsupported mixed migration history with 134_FeaturePluginState in effect_sql_migrations.",
    );
  }
  if (federation !== undefined && !base) {
    return badState("Federation history without its base migration history.");
  }
  const names = new Map<number, string>(federationEntries.map(([id, name]) => [id, name]));
  for (const { id, name } of federation ?? []) {
    if (names.get(id) !== name) {
      return badState(`Unsupported federation migration ${id}_${name}.`);
    }
  }
  // An unrecorded entry may fill a gap only while the schema agrees it never ran.
  const recorded = new Set(federation?.map(({ id }) => id));
  for (const [id, , , tables, indexes = []] of federationEntries) {
    const applied = recorded.has(id);
    for (const [type, names] of [
      ["table", tables],
      ["index", indexes],
    ] as const) {
      for (const name of names) {
        if (applied ? schema.get(name) !== type : schema.has(name)) {
          return badState(
            `The federation migration history disagrees with the schema for ${name}.`,
          );
        }
      }
    }
  }
}

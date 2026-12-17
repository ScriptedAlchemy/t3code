import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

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
  ],
  [
    149,
    "ExecutionEvidenceIndexes",
    () => import("./FederationMigrations/149_ExecutionEvidenceIndexes.ts"),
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
  ],
] as const;

export const federationManifest = federationEntries.map(([id, name]) => [id, name] as const);
export const federationTable = "federation_sql_migrations";

// Both startup and read-only preflight must see the same partial indexes.
export const migrationSchemaSql = `SELECT name FROM sqlite_master
  WHERE type = 'table' AND name COLLATE NOCASE NOT IN (
    'orchestration_v2_routing_coordinator_child',
    'idx_orchestration_events_thread_project_evidence',
    'idx_orchestration_events_thread_pr_evidence',
    'orchestration_v2_projection_runs_evidence_active_idx',
    'orchestration_v2_projection_nodes_evidence_active_idx',
    'orchestration_v2_projection_subagents_evidence_active_idx',
    'orchestration_v2_projection_runtime_requests_evidence_active_idx'
  )
  UNION ALL SELECT name FROM pragma_index_list('orchestration_v2_projection_runs')
  WHERE name = 'orchestration_v2_routing_coordinator_child' AND "unique" = 1 AND partial = 1
  UNION ALL SELECT name FROM pragma_index_list('orchestration_events')
  WHERE partial = 1 AND name IN (
    'idx_orchestration_events_thread_project_evidence',
    'idx_orchestration_events_thread_pr_evidence'
  )
  UNION ALL SELECT name FROM pragma_index_list('orchestration_v2_projection_runs')
  WHERE name = 'orchestration_v2_projection_runs_evidence_active_idx' AND partial = 1
  UNION ALL SELECT name FROM pragma_index_list('orchestration_v2_projection_nodes')
  WHERE name = 'orchestration_v2_projection_nodes_evidence_active_idx' AND partial = 1
  UNION ALL SELECT name FROM pragma_index_list('orchestration_v2_projection_subagents')
  WHERE name = 'orchestration_v2_projection_subagents_evidence_active_idx' AND partial = 1
  UNION ALL SELECT name FROM pragma_index_list('orchestration_v2_projection_runtime_requests')
  WHERE name = 'orchestration_v2_projection_runtime_requests_evidence_active_idx' AND partial = 1`;

type Row = { readonly id: number; readonly name: string };
export interface DatabaseHistory {
  readonly upstream: ReadonlyArray<Row>;
  readonly federation?: ReadonlyArray<Row> | undefined;
  readonly tables: ReadonlyArray<string>;
}

// Older releases shared one ledger and numbered upstream's link-label refresh 154.
export function normalizeHistory({ upstream, federation, tables }: DatabaseHistory) {
  const legacy = upstream.some(({ id, name }) => id === 134 && name === "FeaturePluginState");
  if (legacy && federation !== undefined)
    return { reason: "Both legacy and separate federation migration histories exist." };
  const names = new Set(tables.map((name) => name.toLowerCase()));
  if (
    tables.some((name) =>
      /^(project_knowledge_|project_code_checkpoint_|conversation_summar)/i.test(name),
    )
  ) {
    return {
      reason: "This database contains fork tables. Use the build that wrote it to export its data.",
    };
  }
  if (!upstream.length && tables.some((name) => /^(orchestration_|projection_)/i.test(name))) {
    return { reason: "This database has an orchestration schema without a migration history." };
  }
  const receipts = legacy
    ? upstream.filter((row) => row.id >= 134 && row.id !== 154)
    : (federation ?? []);
  if (new Set(upstream.map((row) => row.id)).size !== upstream.length)
    return { reason: "Duplicate migration id." };
  if (federation !== undefined && (upstream.at(-1)?.id ?? 0) < 134)
    return { reason: "Federation history without its upstream schema." };
  for (const [index, row] of receipts.entries()) {
    const entry = federationEntries[index];
    if (!entry || entry[0] !== row.id || entry[1] !== row.name) {
      return { reason: `Unsupported federation migration ${row.id}_${row.name}.` };
    }
  }
  for (const [index, [, , , required]] of federationEntries.entries()) {
    const applied = index < receipts.length;
    if (required.some((table) => names.has(table) !== applied)) {
      return { reason: "The federation schema and migration history disagree." };
    }
  }
  const evidenceApplied = receipts.some(({ id }) => id === 148);
  if (
    names.has("idx_orchestration_events_thread_project_evidence") !== evidenceApplied ||
    names.has("idx_orchestration_events_thread_pr_evidence") !== evidenceApplied
  ) {
    return { reason: "The project evidence indexes and federation migration history disagree." };
  }
  if (!legacy) return { upstream, legacy, federationCount: receipts.length };
  const prefix = upstream.filter((row) => row.id < 134);
  const refresh = upstream.find((row) => row.id === 154);
  if (prefix.at(-1)?.id !== 133 || (refresh && refresh.name !== "RefreshLinkLabelSearchText")) {
    return { reason: "Unrecognized legacy federation migration history." };
  }
  if (refresh) prefix.push({ id: 134, name: refresh.name });
  return { upstream: prefix, legacy, federationCount: receipts.length };
}

const createLedger = Migrator.make({})({ table: federationTable, loader: Migrator.fromRecord({}) });

export const separateFederationHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createLedger;
  yield* sql`INSERT INTO federation_sql_migrations (migration_id,name,created_at)
    SELECT migration_id,name,created_at FROM effect_sql_migrations WHERE migration_id >= 134 AND migration_id <> 154`;
  yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 134 AND migration_id <> 154`;
  yield* sql`UPDATE effect_sql_migrations SET migration_id = 134 WHERE migration_id = 154`;
});

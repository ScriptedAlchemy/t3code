import * as Migrator from "effect/sql/Migrator";

// A new database runs every migration. One shared module makes them one chunk, which Node's
// compile cache writes as one file instead of about 200 when the first server quits.
export const migrationProgram = (ledger: "core" | "federation", id: number) => () =>
  import("./MigrationPrograms.ts").then((programs) => {
    const migration = programs[ledger].get(id);
    if (migration === undefined) throw new Error(`Migration ${id} has no program.`);
    return { default: migration };
  });

export const federationEntries = [
  [
    134,
    "FeaturePluginState",
    migrationProgram("federation", 134),
    ["plugin_feature_state", "plugin_feature_state_migrations", "plugin_feature_state_adoptions"],
  ],
  [
    135,
    "FeatureDomainTransactions",
    migrationProgram("federation", 135),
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
    migrationProgram("federation", 136),
    ["plugin_finalization_definitions", "plugin_finalization_receipts"],
  ],
  [
    137,
    "FeatureContextDeliveries",
    migrationProgram("federation", 137),
    ["plugin_context_deliveries"],
  ],
  [
    138,
    "ThreadPolicyBindings",
    migrationProgram("federation", 138),
    ["orchestration_v2_thread_policy_history"],
  ],
  [
    139,
    "ThreadPolicyCommands",
    migrationProgram("federation", 139),
    ["orchestration_v2_thread_policy_commands"],
  ],
  [
    140,
    "ThreadPolicyContinuations",
    migrationProgram("federation", 140),
    [
      "plugin_thread_policy_continuation_definitions",
      "plugin_thread_policy_observations",
      "plugin_thread_policy_stop_fences",
    ],
  ],
  [
    141,
    "ThreadPolicyWorkKeys",
    migrationProgram("federation", 141),
    ["plugin_thread_policy_work_keys"],
  ],
  [
    142,
    "ThreadPolicyApprovals",
    migrationProgram("federation", 142),
    ["plugin_thread_policy_approvals", "plugin_thread_policy_approval_receipts"],
  ],
  [
    143,
    "FeatureContextHistory",
    migrationProgram("federation", 143),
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
    migrationProgram("federation", 144),
    [],
    ["plugin_task_coalescing", "plugin_task_resource_capacity"],
  ],
  [
    145,
    "FeatureDomainMigrations",
    migrationProgram("federation", 145),
    ["plugin_domain_migrations"],
  ],
  [
    146,
    "ThreadRoutingCoordinators",
    migrationProgram("federation", 146),
    [],
    ["orchestration_v2_routing_coordinator_child"],
  ],
  [
    147,
    "FeatureProjectCollections",
    migrationProgram("federation", 147),
    ["plugin_project_collections", "plugin_project_records", "plugin_project_commits"],
  ],
  [
    148,
    "ThreadProjectEvidenceIndex",
    migrationProgram("federation", 148),
    [],
    [
      "idx_orchestration_events_thread_project_evidence",
      "idx_orchestration_events_thread_pr_evidence",
    ],
  ],
  [
    149,
    "ExecutionEvidenceIndexes",
    migrationProgram("federation", 149),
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
    migrationProgram("federation", 150),
    ["orchestration_v2_execution_evidence_changes"],
  ],
  [
    151,
    "ProviderThreadMetadata",
    migrationProgram("federation", 151),
    [],
    ["orchestration_v2_thread_metadata_sequence_idx"],
  ],
  [152, "IsolateSubagentPromptAnchors", migrationProgram("federation", 152), []],
  [
    153,
    "FeatureProviderDispatches",
    migrationProgram("federation", 153),
    ["t3_feature_provider_dispatches"],
  ],
  [
    155,
    "RestoreProviderMetadataRevisions",
    migrationProgram("federation", 155),
    [],
    ["orchestration_v2_active_provider_selection_idx"],
  ],
  [156, "TurnItemEvidenceRevisions", migrationProgram("federation", 156), []],
  [
    157,
    "AttachmentRemovals",
    migrationProgram("federation", 157),
    ["orchestration_v2_attachment_removals"],
    ["orchestration_v2_projection_messages_files_idx"],
  ],
  [
    158,
    "ThreadPolicyStopExceptions",
    migrationProgram("federation", 158),
    ["plugin_thread_policy_stop_exceptions"],
  ],
  [159, "RestoreThreadPolicySummaries", migrationProgram("federation", 159), []],
  [160, "EffectClaimId", migrationProgram("federation", 160), []],
  [
    161,
    "ProgressChanges",
    migrationProgram("federation", 161),
    ["orchestration_v2_progress_changes"],
    ["orchestration_v2_progress_changes_thread_idx"],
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

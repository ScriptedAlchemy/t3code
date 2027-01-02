import { PluginOperationDeclaration } from "@t3tools/contracts/plugins";
import { PluginCommandConfirmation } from "@t3tools/contracts/pluginScreens";
import * as Schema from "effect/Schema";

import { FeatureStateMigrationDeclaration } from "./featureState.ts";
import {
  FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS,
  FEATURE_TASK_MAX_TIMEOUT_MS,
  featureTaskMaxTimeoutMs,
} from "./featureTaskLimits.ts";

export const FeatureDomainIdentifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/),
);
const Version = Schema.Int.check(Schema.isGreaterThan(0));
const bounded = <S extends Schema.Top>(schema: S) =>
  Schema.Array(schema).check(Schema.isMaxLength(32));

export const FeatureDomainCommandDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: FeatureDomainIdentifier,
  /**
   * `"project"` runs without a thread, and `"environment"` without a project too. Absent for a
   * thread command.
   */
  scope: Schema.optionalKey(Schema.Literals(["project", "environment"])),
  /** Refused unless the caller says it was confirmed. Declare it for what cannot be undone. */
  confirm: Schema.optionalKey(PluginCommandConfirmation),
});

export const FeatureDomainEventDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: Version,
});

export const FeatureTaskDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: Version,
  lane: Schema.Literals(["maintenance", "turn"]),
  resourceClass: Schema.optionalKey(Schema.Literals(["general", "cpu", "network", "generation"])),
  coalescing: Schema.optionalKey(Schema.Literals(["none", "latest"])),
  cancellation: Schema.optionalKey(Schema.Literals(["thread", "root"])),
  sources: Schema.optionalKey(Schema.Literal("domain-revisions")),
  recovery: Schema.Literals(["replay-safe", "process-bound"]),
  maxAttempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  /**
   * How long one attempt may run: up to 30 seconds, or up to 10 minutes for a `generation` task in
   * the `maintenance` lane. A host from before the longer limit refuses the whole release.
   */
  timeoutMs: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS }),
  ),
  retryDelayMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30_000 })),
}).check(
  Schema.makeFilter((task) => task.timeoutMs <= featureTaskMaxTimeoutMs(task), {
    message: `Only a generation task in the maintenance lane may run longer than ${FEATURE_TASK_MAX_TIMEOUT_MS} ms.`,
  }),
);

export const FeatureDomainDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  stateVersion: Version,
  commands: bounded(FeatureDomainCommandDeclaration),
  events: bounded(FeatureDomainEventDeclaration),
  tasks: bounded(FeatureTaskDeclaration),
  migrations: Schema.optionalKey(bounded(FeatureStateMigrationDeclaration)),
});
type FeatureDomainDeclaration = typeof FeatureDomainDeclaration.Type;

const decodeDomainDeclaration = Schema.decodeSync(FeatureDomainDeclaration);

export function validateFeatureDomainDeclaration(declaration: FeatureDomainDeclaration): void {
  decodeDomainDeclaration(declaration);
  for (const entries of [declaration.commands, declaration.events, declaration.tasks]) {
    if (new Set(entries.map((entry) => entry.localId)).size !== entries.length) {
      throw new Error("A feature domain declares a contribution more than once.");
    }
  }
  if (declaration.migrations !== undefined) {
    const ids = new Set<string>();
    for (const [index, migration] of declaration.migrations.entries()) {
      if (
        migration.fromVersion !== index + 1 ||
        migration.toVersion !== index + 2 ||
        ids.has(migration.id)
      )
        throw new Error(
          "Mutable domain migrations must be unique and contiguous from state version one.",
        );
      ids.add(migration.id);
    }
    if (declaration.migrations.length !== declaration.stateVersion - 1)
      throw new Error("Mutable domain migration history must reach its declared state version.");
  }
}

export const FeatureProjectCollectionDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  minimumReaderVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  migrations: Schema.Array(FeatureStateMigrationDeclaration).check(Schema.isMaxLength(128)),
});
type FeatureProjectCollectionDeclaration = typeof FeatureProjectCollectionDeclaration.Type;

export function validateFeatureProjectCollectionDeclaration(
  declaration: FeatureProjectCollectionDeclaration,
): void {
  if (
    declaration.minimumReaderVersion > declaration.schemaVersion ||
    declaration.migrations.length !== declaration.schemaVersion - 1
  )
    throw new Error("Project collection migrations must reach the declared schema version.");
  const ids = new Set<string>();
  for (const [index, migration] of declaration.migrations.entries()) {
    if (
      migration.fromVersion !== index + 1 ||
      migration.toVersion !== index + 2 ||
      ids.has(migration.id)
    )
      throw new Error(
        "Project collection migrations must be unique and contiguous from version one.",
      );
    ids.add(migration.id);
  }
}

const FeatureContextPhase = Schema.Literals(["start", "steer"]);
export const FeatureContextDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  order: Schema.Int.check(Schema.isBetween({ minimum: -10_000, maximum: 10_000 })),
  policy: Schema.Literals(["optional", "required"]),
  maxTokens: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_000 })),
  phases: Schema.NonEmptyArray(FeatureContextPhase).check(Schema.isMaxLength(2)),
  sessionTransition: Schema.optionalKey(Schema.Literal("1")),
  handoffSummary: Schema.optionalKey(Schema.Literal("1")),
});

export const FeatureEvidenceDeclaration = Schema.Struct({
  openIssues: Schema.optionalKey(Schema.Literal(true)),
  openPullRequests: Schema.optionalKey(Schema.Literal(true)),
  projectWorktrees: Schema.optionalKey(Schema.Literal(true)),
  projectFolder: Schema.optionalKey(Schema.Literal(true)),
  checkoutExclusions: Schema.optionalKey(Schema.Literal(true)),
  latestCompaction: Schema.optionalKey(Schema.Literal(true)),
  projectThreads: Schema.optionalKey(Schema.Literal(true)),
  messageTurnItems: Schema.optionalKey(Schema.Literal(true)),
  checkpointFileVersions: Schema.optionalKey(Schema.Literal(true)),
  version: Schema.Literals(["1", "2", "3"]),
});

const Identifier = PluginOperationDeclaration.fields.version;

const FeatureServiceToken = Schema.Struct({
  id: Identifier,
  version: Identifier,
  scope: Schema.Literals(["environment", "project", "thread"]),
  target: Schema.Literals(["node", "web", "native"]),
});
type FeatureServiceToken = typeof FeatureServiceToken.Type;

export const NATIVE_SERVICE_TARGET_REFUSAL =
  "Native-target services belong in a native release at format 2, not in a feature release." as const;

export const FeatureProvidedService = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  token: FeatureServiceToken,
});

export const FeatureServiceDependency = Schema.Struct({
  ...FeatureProvidedService.fields,
  providers: Schema.NonEmptyArray(Identifier).check(Schema.isMaxLength(16)),
});

export function featureServiceKey(token: FeatureServiceToken): string {
  return JSON.stringify([token.id, token.version, token.scope, token.target]);
}

const FeatureFinalizationPhase = Schema.Literals(["terminal", "checkpoint-ready"]);
const FeatureFinalizationStatus = Schema.Literals([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

export const FeatureFinalizationDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  phase: FeatureFinalizationPhase,
  domainId: FeatureDomainIdentifier,
  taskId: FeatureDomainIdentifier,
  taskVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  statuses: Schema.NonEmptyArray(FeatureFinalizationStatus).check(Schema.isMaxLength(4)),
  includeResultText: Schema.optionalKey(Schema.Literal(false)),
  /** Join requests with this key in the same thread, plugin and domain. Defaults to the private finalization queue. */
  serializationKey: Schema.optionalKey(FeatureDomainIdentifier),
});

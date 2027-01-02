import { PluginPreviewDeclaration } from "@t3tools/contracts/pluginPreview";
import {
  FeatureOperationDeclaration,
  PluginModelRole,
  PluginSkillPack,
  PluginOperationDeclaration,
  PluginSubscriptionDeclaration,
} from "@t3tools/contracts/plugins";
import { PluginScreenDeclaration } from "@t3tools/contracts/pluginScreens";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  ThreadKindDeclaration,
  ThreadPolicySelection,
} from "@t3tools/contracts/threadPolicy";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as SchemaParser from "effect/SchemaParser";

import { FeatureAgentCommandsDeclaration } from "./agentCommands.ts";
import { ProviderPluginRelease } from "./release.ts";
import {
  FeatureContextDeclaration,
  FeatureDomainDeclaration,
  FeatureDomainIdentifier,
  FeatureEvidenceDeclaration,
  FeatureFinalizationDeclaration,
  FeatureProjectCollectionDeclaration,
  FeatureProvidedService,
  FeatureServiceDependency,
  NATIVE_SERVICE_TARGET_REFUSAL,
  featureServiceKey,
  validateFeatureDomainDeclaration,
  validateFeatureProjectCollectionDeclaration,
} from "./featureReleaseDeclarations.ts";
import {
  FeatureProjectWorkerDeclaration,
  validateFeatureProjectWorkerDeclaration,
} from "./featureProjectWorkers.ts";
import { FeatureResourceDeclaration, assertFeatureResourcePaths } from "./featureResources.ts";
import {
  FeatureUiContributionDeclaration,
  declaredScreenViews,
  projectFeatureUiRelease,
  validateFeatureUiContributions,
} from "./featureReleaseUi.ts";
import { FeatureStateDeclaration, validateFeatureStateDeclaration } from "./featureState.ts";
import { FEATURE_TASK_MAX_TIMEOUT_MS } from "./featureTaskLimits.ts";
import {
  UiContributionDeclaration,
  BROWSER_UI_CONTRIBUTION_KINDS,
  BrowserNavigationDenyDeclaration,
  UiPluginRelease,
  UiPluginSelection,
  decodeBrowserUiPluginSelection,
  type BrowserUiPluginRelease,
} from "./uiMetadata.ts";

export { uiContributionId } from "./uiMetadata.ts";

export const FEATURE_PLUGIN_API_VERSION = "1";

const releaseFields = {
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  hostApiVersion: ProviderPluginRelease.fields.hostApiVersion,
  effectVersion: ProviderPluginRelease.fields.effectVersion,
  reactVersion: ProviderPluginRelease.fields.effectVersion,
  state: Schema.optionalKey(FeatureStateDeclaration),
};

const unsupportedDeclaration = Schema.optionalKey(Schema.Never);
const HostedFeaturePluginRelease = Schema.Struct({
  format: Schema.Literals([1, 2]),
  ...releaseFields,
  operations: Schema.NonEmptyArray(PluginOperationDeclaration),
  contributions: Schema.NonEmptyArray(UiContributionDeclaration),
  artifacts: ProviderPluginRelease.fields.artifacts,
  historySearch: unsupportedDeclaration,
  evidence: unsupportedDeclaration,
  previews: unsupportedDeclaration,
  contexts: unsupportedDeclaration,
  providedServices: unsupportedDeclaration,
  requiredServices: unsupportedDeclaration,
  optionalServices: unsupportedDeclaration,
  threadKinds: unsupportedDeclaration,
  projectStorage: unsupportedDeclaration,
  projectStorageWatch: unsupportedDeclaration,
  threadWake: unsupportedDeclaration,
  projectWorkers: unsupportedDeclaration,
  domains: unsupportedDeclaration,
  tools: unsupportedDeclaration,
  modelRoles: unsupportedDeclaration,
  modelEvaluation: unsupportedDeclaration,
  agentCommands: unsupportedDeclaration,
  skillPack: unsupportedDeclaration,
  nativeInput: unsupportedDeclaration,
  hostResources: unsupportedDeclaration,
  finalizations: unsupportedDeclaration,
  subscriptions: unsupportedDeclaration,
  resources: unsupportedDeclaration,
  screens: unsupportedDeclaration,
});

const FeatureToolMetadata = {
  localId: PluginOperationDeclaration.fields.localId.check(Schema.isMaxLength(32)),
  title: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(128)),
  /** Optional vocabulary for the host's tool search. Never an invocation alias or a grant. */
  searchTerms: Schema.optionalKey(
    Schema.NonEmptyArray(
      Schema.String.check(Schema.isTrimmed(), Schema.isBetweenLength(1, 64)),
    ).check(Schema.isMaxLength(12)),
  ),
  description: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isTrimmed(),
    Schema.isMaxLength(1024),
  ),
};
const FeatureReadToolMetadata = {
  ...FeatureToolMetadata,
  access: Schema.Literal("read"),
  operationId: PluginOperationDeclaration.fields.localId,
  descendantRead: Schema.optionalKey(Schema.Literal(true)),
};
export const FeatureToolDeclaration = Schema.Union([
  Schema.Struct({
    ...FeatureReadToolMetadata,
    resultMedia: Schema.Literal("preview-observation"),
    descendantRead: Schema.optionalKey(Schema.Never),
    linkedEnvironments: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    ...FeatureReadToolMetadata,
    resultMedia: Schema.optionalKey(Schema.Never),
    linkedEnvironments: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    ...FeatureToolMetadata,
    access: Schema.Literal("command"),
    descendantRead: Schema.optionalKey(Schema.Never),
    linkedEnvironments: Schema.optionalKey(Schema.Never),
    domainId: FeatureDomainIdentifier,
    commandId: FeatureDomainIdentifier,
    commandVersion: FeatureDomainIdentifier,
    effects: Schema.Literals(["data", "host"]),
  }),
]);

export type FeatureToolDeclaration = typeof FeatureToolDeclaration.Type;

/**
 * What else keeps a user's request for native input open, beyond the message that started the run.
 * "steer" is a message the user sends from web or mobile into a turn that is already running.
 */
export const FeatureNativeInputContinuation = Schema.Literal("steer");
export type FeatureNativeInputContinuation = typeof FeatureNativeInputContinuation.Type;

/**
 * This plugin captures and clicks native windows of the execution host through the named preview,
 * and the named operation ends its session. The host keeps the user's access for every plugin that
 * declares it, and admits its operations only while that access and a user's request allow them.
 * A request is the user's message that started the run, unless `continues` names more.
 */
export const FeatureNativeInputDeclaration = Schema.Struct({
  preview: PluginPreviewDeclaration.fields.localId,
  stop: PluginOperationDeclaration.fields.localId,
  continues: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureNativeInputContinuation).check(Schema.isMaxLength(1)),
  ),
});
export type FeatureNativeInputDeclaration = typeof FeatureNativeInputDeclaration.Type;

const newerReleaseFields = {
  ...releaseFields,
  operations: Schema.Array(FeatureOperationDeclaration),
  contributions: Schema.Array(FeatureUiContributionDeclaration),
  artifacts: Schema.Struct({
    node: ProviderPluginRelease.fields.artifacts.fields.node,
    web: Schema.optionalKey(ProviderPluginRelease.fields.artifacts.fields.web),
  }),
  historySearch: Schema.optionalKey(Schema.Literal("1")),
  evidence: Schema.optionalKey(FeatureEvidenceDeclaration),
  previews: Schema.optionalKey(
    Schema.NonEmptyArray(PluginPreviewDeclaration).check(Schema.isMaxLength(16)),
  ),
  contexts: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureContextDeclaration).check(Schema.isMaxLength(32)),
  ),
  providedServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProvidedService).check(Schema.isMaxLength(32)),
  ),
  requiredServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureServiceDependency).check(Schema.isMaxLength(32)),
  ),
  optionalServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureServiceDependency).check(Schema.isMaxLength(32)),
  ),
  threadKinds: Schema.optionalKey(
    Schema.NonEmptyArray(ThreadKindDeclaration).check(Schema.isMaxLength(32)),
  ),
  projectStorage: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProjectCollectionDeclaration).check(Schema.isMaxLength(16)),
  ),
  projectStorageWatch: Schema.optionalKey(Schema.Literal("1")),
  /** Lets this release's plans use the `thread.wake` intent. */
  threadWake: Schema.optionalKey(Schema.Literal("1")),
  /** Lets this release's operations read `FeatureHostResources`. */
  hostResources: Schema.optionalKey(Schema.Literal("1")),
  projectWorkers: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProjectWorkerDeclaration).check(Schema.isMaxLength(16)),
  ),
  domains: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureDomainDeclaration).check(Schema.isMaxLength(32)),
  ),
  tools: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureToolDeclaration).check(Schema.isMaxLength(32)),
  ),
  modelEvaluation: Schema.optionalKey(Schema.Literal("1")),
  agentCommands: Schema.optionalKey(FeatureAgentCommandsDeclaration),
  skillPack: Schema.optionalKey(PluginSkillPack),
  nativeInput: Schema.optionalKey(FeatureNativeInputDeclaration),
  modelRoles: Schema.optionalKey(
    Schema.NonEmptyArray(PluginModelRole).check(
      Schema.isMaxLength(32),
      Schema.makeFilter(
        (roles) => new Set(roles.map(({ localId }) => localId)).size === roles.length,
        { message: "Model role IDs must be unique" },
      ),
    ),
  ),
  finalizations: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureFinalizationDeclaration).check(Schema.isMaxLength(32)),
  ),
  subscriptions: Schema.optionalKey(
    Schema.NonEmptyArray(PluginSubscriptionDeclaration).check(Schema.isMaxLength(32)),
  ),
  resources: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureResourceDeclaration).check(Schema.isMaxLength(32)),
  ),
  /** Screens the host draws on every client from the plugin's page in Settings. */
  screens: Schema.optionalKey(
    Schema.NonEmptyArray(PluginScreenDeclaration).check(Schema.isMaxLength(16)),
  ),
};

const NewerFeaturePluginRelease = Schema.Struct({
  format: Schema.Literals([
    3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
  ]),
  ...newerReleaseFields,
});
const Format29FeaturePluginRelease = Schema.Struct({
  format: Schema.Literal(29),
  ...newerReleaseFields,
});
type Format29FeaturePluginRelease = typeof Format29FeaturePluginRelease.Type;

const StrictFormat29FeaturePluginRelease =
  Schema.declareConstructor<Format29FeaturePluginRelease>()(
    [Format29FeaturePluginRelease],
    ([release]) =>
      (input, _ast, options) =>
        SchemaParser.decodeUnknownEffect(release)(input, { ...options, onExcessProperty: "error" }),
  );

export const FeaturePluginRelease = Schema.Union([
  HostedFeaturePluginRelease,
  NewerFeaturePluginRelease,
  StrictFormat29FeaturePluginRelease,
]);
export type FeaturePluginRelease = typeof FeaturePluginRelease.Type;

/** Formats carried by the original two-target distribution pointer. */
export function isBundledFeatureRelease(
  release: FeaturePluginRelease,
): release is typeof HostedFeaturePluginRelease.Type {
  return release.format === 1 || release.format === 2;
}

/** Only admit complete releases. The metadata reader also knows about capabilities
 * that have no execution path in this host. Never silently omit one at activation. */
export function isHostedFeatureRelease(release: FeaturePluginRelease): boolean {
  if (isBundledFeatureRelease(release)) return true;
  return (
    release.format === 29 &&
    (!release.resources || release.domains?.some((domain) => domain.tasks.length > 0) === true) &&
    release.contributions.every(({ kind }) => BROWSER_UI_CONTRIBUTION_KINDS.has(kind)) &&
    [release.providedServices, release.requiredServices, release.optionalServices].every(
      (services) =>
        !services?.some(
          ({ token }) =>
            token.target === "native" ||
            (token.target === "web" && release.artifacts.web === undefined),
        ),
    )
  );
}

export const FeaturePluginSelection = Schema.Struct({
  format: Schema.Literals([1, 2]),
  plugins: Schema.Array(Schema.Struct({ enabled: Schema.Boolean, release: FeaturePluginRelease })),
  /** Format 2. Settings opt in with `defaultThreadPolicySelection: "distribution"`. */
  defaultThreadPolicySelection: Schema.optionalKey(ThreadPolicySelection),
});
export type FeaturePluginSelection = typeof FeaturePluginSelection.Type;

const PackableBrowserFeatureRelease = Schema.Struct({
  ...UiPluginRelease.fields,
  contributions: Schema.NonEmptyArray(
    Schema.Union([...UiContributionDeclaration.members, BrowserNavigationDenyDeclaration]),
  ),
});

export const PackableFeatureSelection = Schema.Union([
  FeaturePluginSelection,
  Schema.Struct({
    format: Schema.Literal(1),
    plugins: Schema.Array(
      Schema.Struct({ enabled: Schema.Boolean, release: PackableBrowserFeatureRelease }),
    ),
  }),
]);

export const BrowserFeatureRelease = Schema.Struct({
  ...PackableBrowserFeatureRelease.fields,
  effectVersion: releaseFields.effectVersion,
});
export type BrowserFeatureRelease = typeof BrowserFeatureRelease.Type;

export const InstalledFeatureSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(
    Schema.Struct({
      enabled: Schema.Boolean,
      release: Schema.Union([FeaturePluginRelease, BrowserFeatureRelease]),
    }),
  ),
});
export type InstalledFeatureSelection = typeof InstalledFeatureSelection.Type;
export type ActiveFeatureSelection = InstalledFeatureSelection &
  Pick<UiPluginSelection, "selectedEditor" | "selectedReplacement">;
export type InstalledFeatureRelease = InstalledFeatureSelection["plugins"][number]["release"];

const decodeSelection = Schema.decodeUnknownSync(FeaturePluginSelection);
const sameThreadPolicySelection = Schema.toEquivalence(ThreadPolicySelection);
const decodeInstalledSelection = Schema.decodeUnknownSync(InstalledFeatureSelection, {
  onExcessProperty: "error",
});

export function toFeatureUiRelease(release: InstalledFeatureRelease): BrowserUiPluginRelease {
  if ("operations" in release && !isHostedFeatureRelease(release)) {
    throw new Error(`Feature manifest format ${release.format} is unsupported by this host.`);
  }
  const browser = projectFeatureUiRelease(release);
  if (!browser) throw new Error("Feature release has no browser contributions.");
  return browser;
}

export function decodeFeaturePluginSelection(
  input: unknown,
  options?: SchemaAST.ParseOptions,
): FeaturePluginSelection {
  const selection = decodeSelection(input, options);
  validateSelectedFeatures(selection);
  validateDistributionThreadPolicy(selection);
  return selection;
}

/** A distribution default must name built-in chat or a kind its enabled, hosted release declares. */
function validateDistributionThreadPolicy(selection: FeaturePluginSelection): void {
  const policy = selection.defaultThreadPolicySelection;
  if (policy === undefined) return;
  if (selection.format < 2)
    throw new Error("A distribution thread policy default requires selection format 2.");
  if (policy.kind.pluginId === BUILTIN_CHAT_POLICY_BINDING.kind.pluginId) {
    if (!sameThreadPolicySelection(policy, BUILTIN_CHAT_POLICY_BINDING))
      throw new Error("The distribution's built-in thread policy is incompatible.");
    return;
  }
  const selected = selection.plugins.find(
    ({ enabled, release }) =>
      enabled && release.pluginId === policy.kind.pluginId && isHostedFeatureRelease(release),
  );
  const kind = selected?.release.threadKinds?.find(
    ({ localId }) => localId === policy.kind.localId,
  );
  if (
    kind === undefined ||
    kind.contractVersion !== policy.kind.contractVersion ||
    kind.configVersion !== policy.configVersion
  )
    throw new Error("The distribution default requires an enabled compatible thread kind.");
}

export function decodeInstalledFeatureSelection(input: unknown): InstalledFeatureSelection {
  const selection = decodeInstalledSelection(input);
  validateSelectedFeatures(selection);
  return selection;
}

export function projectServerFeatures(selection: InstalledFeatureSelection) {
  return {
    format: 1 as const,
    plugins: selection.plugins.flatMap(({ enabled, release }) =>
      "operations" in release ? [{ enabled, release }] : [],
    ),
  };
}

function validateSelectedFeatures(selection: Pick<InstalledFeatureSelection, "plugins">): void {
  const total = (count: (release: FeaturePluginRelease) => number) =>
    selection.plugins.reduce(
      (sum, { release }) => sum + ("operations" in release ? count(release) : 0),
      0,
    );
  if (
    total(
      (release) =>
        (release.providedServices?.length ?? 0) +
        (release.requiredServices?.length ?? 0) +
        (release.optionalServices?.length ?? 0),
    ) > 256
  )
    throw new Error("A feature selection exceeds the declared service limit.");
  if (total((release) => release.contexts?.length ?? 0) > 128)
    throw new Error("A feature selection exceeds the context contributor limit.");
  if (total((release) => release.threadKinds?.length ?? 0) > 128)
    throw new Error("A feature selection exceeds the thread kind limit.");
  const pluginIds = new Set<string>();
  const namespaces = new Set<string>();
  const agentCommands = new Set<string>();
  for (const { enabled, release } of selection.plugins) {
    if (pluginIds.has(release.pluginId)) {
      throw new Error(`Feature plugin '${release.pluginId}' has more than one selected release.`);
    }
    pluginIds.add(release.pluginId);
    if (!("operations" in release)) continue;
    validateFeatureReleaseState(release);
    if (enabled && release.state) {
      const { namespace } = release.state;
      if (namespaces.has(namespace)) {
        throw new Error(`Feature state namespace '${namespace}' has more than one owner.`);
      }
      namespaces.add(namespace);
    }
    for (const name of (enabled && release.agentCommands) || []) {
      if (agentCommands.has(name)) {
        throw new Error(`Agent command '${name}' has more than one owner.`);
      }
      agentCommands.add(name);
    }
    const operationIds = new Set<string>();
    for (const operation of release.operations) {
      if (operationIds.has(operation.localId)) {
        throw new Error(
          `Feature plugin '${release.pluginId}' declares an operation more than once.`,
        );
      }
      operationIds.add(operation.localId);
    }
  }
  decodeBrowserUiPluginSelection({
    format: 1,
    plugins: selection.plugins.flatMap(({ enabled, release }) =>
      (!("operations" in release) || isHostedFeatureRelease(release)) &&
      (release.contributions.length > 0 ||
        ("screens" in release && declaredScreenViews(release).length > 0))
        ? [{ enabled, release: toFeatureUiRelease(release) }]
        : [],
    ),
  });
}

export function validateFeatureReleaseState(release: FeaturePluginRelease): void {
  if (isBundledFeatureRelease(release)) {
    if (release.format === 1) {
      if (release.state !== undefined) {
        throw new Error("Stateful feature releases require manifest format 2.");
      }
      return;
    }
    if (release.state === undefined) {
      throw new Error("Feature release format 2 requires a state declaration.");
    }
    validateFeatureStateDeclaration(release.state);
    return;
  }
  if (
    release.modelEvaluation &&
    (release.format !== 29 || release.pluginId !== "t3/model-evaluations")
  )
    throw new Error("Only the model evaluations plugin can use the saved evaluation consent.");
  if (release.agentCommands && release.format !== 29)
    throw new Error("Agent commands require manifest format 29.");
  const { skillPack } = release;
  if (skillPack !== undefined) {
    const operation = release.operations.find((entry) => entry.localId === skillPack.operationId);
    if (operation?.scope !== "project")
      throw new Error("A plugin skill pack requires a declared project read operation.");
  }
  const { nativeInput } = release;
  if (nativeInput !== undefined) {
    if (release.format < 29) throw new Error("Native input requires manifest format 29 or later.");
    if (!release.previews?.some((preview) => preview.localId === nativeInput.preview))
      throw new Error("Native input requires its declared preview.");
    if (!release.operations.some((operation) => operation.localId === nativeInput.stop))
      throw new Error("Native input requires its declared stop operation.");
  }
  validateFeatureUiContributions(release.pluginId, release.contributions);
  if (
    release.historySearch &&
    (release.format !== 29 || release.pluginId !== "t3/external-history")
  )
    throw new Error("Only the external history plugin can supply the history search reader.");
  if (release.projectWorkers !== undefined && release.format < 27)
    throw new Error("Project workers require manifest format 27 or later.");
  const workerIds = new Set<string>();
  for (const worker of release.projectWorkers ?? []) {
    validateFeatureProjectWorkerDeclaration(worker);
    if (release.format === 29 && worker.resources !== undefined)
      validateProjectWorkerResourceTargets(worker.resources);
    if (worker.evidence !== undefined && release.format < 28)
      throw new Error("Project worker evidence requires manifest format 28 or later.");
    if (worker.evidence?.version === "2" && release.format < 29)
      throw new Error("Project worker execution evidence requires manifest format 29 or later.");
    if (workerIds.has(worker.localId))
      throw new Error("A feature declares duplicate project workers.");
    workerIds.add(worker.localId);
  }
  if (release.projectStorage !== undefined && release.format < 23)
    throw new Error("Project collections require manifest format 23 or later.");
  if (release.projectStorageWatch && (release.format < 29 || !release.projectStorage))
    throw new Error(
      "Project collection watches require format 29 and declared project collections.",
    );
  if (release.hostResources && release.format < 29)
    throw new Error("Host resources require manifest format 29 or later.");
  if (release.threadWake && (release.format < 29 || !release.domains))
    throw new Error("Waking a thread requires format 29 and a declared domain.");
  const collectionIds = new Set<string>();
  for (const declaration of release.projectStorage ?? []) {
    validateFeatureProjectCollectionDeclaration(declaration);
    if (collectionIds.has(declaration.localId))
      throw new Error("A feature declares duplicate project collections.");
    collectionIds.add(declaration.localId);
  }
  if (
    release.format < 17 &&
    (release.providedServices !== undefined ||
      release.requiredServices !== undefined ||
      release.optionalServices !== undefined)
  )
    throw new Error("Declared feature services require manifest format 17 or later.");
  const providedIds = new Set<string>();
  const providedTokens = new Set<string>();
  for (const service of release.providedServices ?? []) {
    if (service.token.target === "native") throw new Error(NATIVE_SERVICE_TARGET_REFUSAL);
    if (release.artifacts[service.token.target] === undefined)
      throw new Error("A provided service requires an artifact for its own target.");
    const key = featureServiceKey(service.token);
    if (providedIds.has(service.localId) || providedTokens.has(key))
      throw new Error("A feature provides the same service more than once.");
    providedIds.add(service.localId);
    providedTokens.add(key);
  }
  const dependencies = new Set<string>();
  for (const service of [
    ...(release.requiredServices ?? []),
    ...(release.optionalServices ?? []),
  ]) {
    if (service.token.target === "native") throw new Error(NATIVE_SERVICE_TARGET_REFUSAL);
    if (release.format === 29 && release.artifacts[service.token.target] === undefined)
      throw new Error("A feature service dependency requires an artifact for its own target.");
    if (
      dependencies.has(service.localId) ||
      new Set(service.providers).size !== service.providers.length
    )
      throw new Error("A feature declares duplicate service dependencies or permitted providers.");
    dependencies.add(service.localId);
  }
  if (
    release.format < 6 &&
    (release.operations.length === 0 ||
      release.contributions.length === 0 ||
      release.artifacts.web === undefined)
  )
    throw new Error("Feature manifest formats 3–5 require operations and browser contributions.");
  if (release.contributions.length > 0 && release.artifacts.web === undefined)
    throw new Error("Browser contributions require a browser artifact.");
  if (
    release.operations.length === 0 &&
    release.contributions.length === 0 &&
    release.domains === undefined &&
    release.contexts === undefined &&
    release.threadKinds === undefined &&
    release.providedServices === undefined &&
    release.requiredServices === undefined &&
    release.optionalServices === undefined &&
    release.modelEvaluation === undefined &&
    release.agentCommands === undefined &&
    release.previews === undefined &&
    release.historySearch === undefined
  )
    throw new Error("A feature must declare an executable capability.");
  if (
    release.contributions.some((contribution) => contribution.kind === "sidebar.collection") &&
    release.format < 26
  )
    throw new Error("Sidebar collection policies require manifest format 26 or later.");
  if (
    release.contributions.some((contribution) => contribution.kind === "composer.context.codec") &&
    release.format < 19
  ) {
    throw new Error("Composer context codecs require manifest format 19 or later.");
  }
  if (release.evidence?.openIssues && release.evidence.version !== "3")
    throw new Error("Open issue evidence requires version 3.");
  if (release.evidence?.openPullRequests && release.evidence.version !== "3")
    throw new Error("Open pull request evidence requires version 3.");
  if (release.evidence?.projectWorktrees) {
    if (release.evidence.version !== "3")
      throw new Error("Project worktree evidence requires version 3.");
    if (!release.projectWorkers?.length)
      throw new Error("Project worktree evidence requires a project worker to query.");
  }
  if (release.evidence?.checkpointFileVersions && release.evidence.version !== "3")
    throw new Error("Checkpoint file version evidence requires version 3.");
  if (release.evidence?.latestCompaction && release.evidence.version !== "3")
    throw new Error("Latest compaction evidence requires version 3.");
  if (release.evidence?.projectFolder) {
    if (release.evidence.version !== "3")
      throw new Error("Project folder evidence requires version 3.");
    if (!release.projectWorkers?.length)
      throw new Error("Project folder evidence requires a project worker for its repositories.");
  }
  if (release.evidence?.checkoutExclusions && !release.evidence.projectFolder)
    throw new Error("Checkout exclusions require project folder evidence.");
  if (release.evidence?.projectThreads && release.evidence.version !== "3")
    throw new Error("Project thread evidence requires version 3.");
  if (release.evidence?.messageTurnItems && release.evidence.version !== "3")
    throw new Error("Message turn item filtering requires evidence version 3.");
  if (release.evidence !== undefined && release.format < 22)
    throw new Error("Feature evidence requires manifest format 22 or later.");
  if (release.evidence?.version === "2" && release.format < 28)
    throw new Error("Canonical thread evidence requires manifest format 28 or later.");
  if (release.evidence?.version === "3" && release.format < 29)
    throw new Error("Execution evidence requires manifest format 29 or later.");
  if (release.previews !== undefined) {
    if (release.format < 16)
      throw new Error("Feature previews require manifest format 16 or later.");
    if (
      new Set(release.previews.map((preview) => preview.localId)).size !== release.previews.length
    )
      throw new Error("A feature declares a preview more than once.");
  }
  if (release.threadKinds !== undefined) {
    if (release.format < 7)
      throw new Error("Feature thread kinds require manifest format 7 or later.");
    const ids = new Set<string>();
    for (const kind of release.threadKinds) {
      if (ids.has(kind.localId))
        throw new Error("A feature declares a thread kind more than once.");
      ids.add(kind.localId);
      const routing = kind.routing;
      if (routing.type === "plugin") {
        if (release.format < 8)
          throw new Error("Feature routing hooks require manifest format 8 or later.");
        if (!release.domains?.some((domain) => domain.localId === routing.domainId))
          throw new Error("A feature routing hook requires its declared domain.");
      }
      const continuation = kind.continuation;
      if (continuation.type === "plugin") {
        if (release.format < 9)
          throw new Error("Feature continuation hooks require manifest format 9 or later.");
        if (!release.domains?.some((domain) => domain.localId === continuation.domainId))
          throw new Error("A feature continuation hook requires its declared domain.");
      }
      if (kind.delegation !== undefined && release.format < 29)
        throw new Error("Feature delegation hooks require manifest format 29 or later.");
    }
  }
  if (release.contexts !== undefined) {
    if (release.format < 6) throw new Error("Feature context requires manifest format 6 or later.");
    const ids = new Set<string>();
    for (const context of release.contexts) {
      if (
        context.sessionTransition !== undefined &&
        (release.format < 25 || !context.phases.includes("start") || release.evidence === undefined)
      )
        throw new Error(
          "Context session transitions require format 25, start phase and canonical evidence.",
        );
      if (
        context.handoffSummary !== undefined &&
        (release.format < 29 || !context.phases.includes("start") || release.evidence === undefined)
      )
        throw new Error("Handoff summaries require format 29, start phase and canonical evidence.");
      if (ids.has(context.localId) || new Set(context.phases).size !== context.phases.length)
        throw new Error("A feature declares a duplicate context contributor or phase.");
      ids.add(context.localId);
    }
  }
  if (release.subscriptions !== undefined || release.resources !== undefined) {
    if (release.format < 5) {
      throw new Error("Feature subscriptions and resources require manifest format 5 or later.");
    }
    const subscriptions = new Set<string>();
    for (const subscription of release.subscriptions ?? []) {
      if (
        subscriptions.has(subscription.localId) ||
        !release.domains?.some((domain) => domain.localId === subscription.domainId)
      ) {
        throw new Error("A feature subscription declares a duplicate or unavailable domain.");
      }
      subscriptions.add(subscription.localId);
    }
    const resources = new Set<string>();
    for (const resource of release.resources ?? []) {
      if (resources.has(resource.localId)) {
        throw new Error("A feature release declares a resource more than once.");
      }
      resources.add(resource.localId);
    }
    assertFeatureResourcePaths(release.resources ?? []);
  }
  if (release.finalizations !== undefined) {
    if (release.format < 4)
      throw new Error("Feature finalizations require manifest format 4 or later.");
    const ids = new Set<string>();
    for (const finalization of release.finalizations) {
      if (finalization.serializationKey !== undefined && release.format < 29)
        throw new Error("Finalization serialization keys require manifest format 29 or later.");
      const domain = release.domains?.find((entry) => entry.localId === finalization.domainId);
      const task = domain?.tasks.find((entry) => entry.localId === finalization.taskId);
      if (
        ids.has(finalization.localId) ||
        task === undefined ||
        task.version !== finalization.taskVersion ||
        new Set(finalization.statuses).size !== finalization.statuses.length
      ) {
        throw new Error("A feature finalization declares a duplicate or unavailable task.");
      }
      ids.add(finalization.localId);
    }
  }
  if (
    release.format < 29 &&
    release.domains?.some((domain) =>
      domain.tasks.some((task) => task.timeoutMs > FEATURE_TASK_MAX_TIMEOUT_MS),
    )
  )
    throw new Error("A task timeout above 30 seconds requires manifest format 29 or later.");
  if (
    release.format < 29 &&
    release.operations.some((operation) => operation.scope === "environment")
  )
    throw new Error("Environment operations require manifest format 29 or later.");
  if (release.screens !== undefined) {
    if (release.format < 29) throw new Error("Plugin screens require manifest format 29 or later.");
    if (new Set(release.screens.map((screen) => screen.localId)).size !== release.screens.length)
      throw new Error("A feature declares a screen more than once.");
    for (const screen of release.screens) {
      if (screen.linkOnly && screen.placements)
        throw new Error("A link-only plugin screen cannot declare menu placements.");
      const operation = release.operations.find((entry) => entry.localId === screen.operationId);
      if (operation === undefined || operation.scope === "thread")
        throw new Error("A plugin screen requires a declared environment or project operation.");
      if (screen.view && operation.scope !== "project")
        throw new Error("A plugin screen with a view requires a project operation.");
      if (screen.view && release.artifacts.web === undefined)
        throw new Error("A plugin screen with a view requires a browser artifact.");
    }
  }
  if (release.tools !== undefined) {
    if (release.format < 4) throw new Error("Feature tools require manifest format 4 or later.");
    const ids = new Set<string>();
    for (const tool of release.tools) {
      if (ids.has(tool.localId)) throw new Error("A feature tool is declared more than once.");
      if (tool.access === "read") {
        const operation = release.operations.find((entry) => entry.localId === tool.operationId);
        if (operation === undefined || operation.access !== tool.access)
          throw new Error("A feature tool declares an unavailable operation.");
        if (
          operation.scope !== "thread" &&
          (release.format < 29 ||
            tool.resultMedia !== undefined ||
            tool.descendantRead !== undefined ||
            (tool.linkedEnvironments !== undefined && operation.scope === "project"))
        )
          throw new Error(
            "A project or environment tool requires format 29 and cannot read previews, descendants or linked environments, except that an environment tool can serve linked environments.",
          );
      } else {
        if (release.format < 24)
          throw new Error("Feature command tools require manifest format 24 or later.");
        const command = release.domains
          ?.find((domain) => domain.localId === tool.domainId)
          ?.commands.find((command) => command.localId === tool.commandId);
        if (command === undefined || command.version !== tool.commandVersion)
          throw new Error("A feature tool declares an unavailable command version.");
        // A data tool runs unasked, which its own project bounds. Nothing bounds this one.
        if (command.scope === "environment" && tool.effects !== "host")
          throw new Error('A tool for an environment command must declare effects "host".');
      }
      ids.add(tool.localId);
    }
  }
  if (release.format === 3 && (release.domains === undefined || release.domains.length === 0)) {
    throw new Error("Feature release format 3 requires domain declarations.");
  }
  const ids = new Set<string>();
  for (const domain of release.domains ?? []) {
    validateFeatureDomainDeclaration(domain);
    if (
      release.format < 29 &&
      domain.commands.some(({ scope, confirm }) => scope !== undefined || confirm !== undefined)
    )
      throw new Error(
        "Project and environment commands, and confirmations, require manifest format 29 or later.",
      );
    if (release.format < 20 && domain.migrations !== undefined)
      throw new Error("Mutable domain migrations require manifest format 20 or later.");
    if (
      release.format < 20 &&
      domain.tasks.some(
        (task) =>
          task.lane !== "maintenance" ||
          task.resourceClass !== undefined ||
          task.coalescing !== undefined ||
          task.cancellation !== undefined ||
          task.sources !== undefined,
      )
    )
      throw new Error(
        "Feature task scheduling and source policies require manifest format 20 or later.",
      );
    if (ids.has(domain.localId)) throw new Error("A feature release declares a domain twice.");
    ids.add(domain.localId);
    if (
      domain.commands.length === 0 &&
      (release.format < 8 ||
        !release.threadKinds?.some(
          (kind) =>
            (kind.routing.type === "plugin" && kind.routing.domainId === domain.localId) ||
            (release.format >= 9 &&
              kind.continuation.type === "plugin" &&
              kind.continuation.domainId === domain.localId),
        ))
    )
      throw new Error("A commandless feature domain requires a routing or continuation hook.");
  }
  if (release.state !== undefined) validateFeatureStateDeclaration(release.state);
}

function validateProjectWorkerResourceTargets(
  resources: NonNullable<FeatureProjectWorkerDeclaration["resources"]>,
): void {
  const localIds = new Set(resources.map((resource) => resource.localId));
  const counts = new Map<string, number>();
  for (const { platforms, architectures } of resources) {
    if (
      new Set(platforms).size !== platforms.length ||
      new Set(architectures).size !== architectures.length
    ) {
      throw new Error("A project worker resource declares a target more than once.");
    }
    for (const platform of platforms) {
      for (const architecture of architectures) {
        const target = `${platform}/${architecture}`;
        counts.set(target, (counts.get(target) ?? 0) + 1);
      }
    }
  }
  if ([...counts.values()].some((count) => count !== localIds.size)) {
    throw new Error("Every project worker resource must be available for each declared target.");
  }
}

export interface FeatureHostCompatibility {
  readonly hostApiVersion: string;
  readonly effectVersion: string;
}

export function validateFeatureReleaseCompatibility(
  release: FeaturePluginRelease,
  host: FeatureHostCompatibility,
): void {
  if (!isHostedFeatureRelease(release)) {
    throw new Error(`Feature manifest format ${release.format} is unsupported by this host.`);
  }
  validateFeatureReleaseState(release);
  validateFeatureHostCompatibility(release, host);
}

export function validateFeatureHostCompatibility(
  release: Pick<FeaturePluginRelease, "pluginId" | "hostApiVersion" | "effectVersion">,
  host: FeatureHostCompatibility,
): void {
  if (release.hostApiVersion !== host.hostApiVersion) {
    throw new Error(
      `Feature plugin '${release.pluginId}' was built for a different version of T3 Code (feature API).`,
    );
  }
  if (release.effectVersion !== host.effectVersion) {
    throw new Error(
      `Feature plugin '${release.pluginId}' was built for a different version of T3 Code (Effect).`,
    );
  }
}

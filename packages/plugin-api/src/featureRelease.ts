import {
  BUILTIN_CHAT_POLICY_BINDING,
  PluginOperationDeclaration,
  PluginSubscriptionDeclaration,
  PluginPreviewDeclaration,
  ThreadPolicySelection,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { ProviderPluginRelease } from "./release.ts";
import { FeatureStateDeclaration, validateFeatureStateDeclaration } from "./featureState.ts";
import {
  FeatureProjectCollectionDeclaration,
  validateFeatureProjectCollectionDeclaration,
} from "./featureProjectStorage.ts";
import {
  FeatureDomainDeclaration,
  FeatureDomainIdentifier,
  validateFeatureDomainDeclaration,
} from "./featureDomain.ts";
import { FeatureFinalizationDeclaration } from "./featureFinalization.ts";
import { FeatureResourceDeclaration, assertFeatureResourcePaths } from "./featureResources.ts";
import {
  FeatureProjectWorkerDeclaration,
  validateFeatureProjectWorkerDeclaration,
} from "./featureProjectWorkers.ts";
import { FeatureContextDeclaration } from "./featureContext.ts";
import { FeatureEvidenceDeclaration } from "./featureEvidence.ts";
import { FeatureThreadKindDeclaration } from "./featureThreadPolicy.ts";
import {
  FeatureProvidedService,
  FeatureServiceDependency,
  featureServiceKey,
  NATIVE_SERVICE_TARGET_REFUSAL,
} from "./featureServices.ts";
import {
  UiContributionDeclaration,
  decodeUiPluginSelection,
  type UiPluginRelease,
} from "./uiMetadata.ts";

/** Older clients decode the entire server config with a thread-only operations schema. */
export function featureOperationCatalog(declarations: ReadonlyArray<PluginOperationDeclaration>) {
  const select = <S extends PluginOperationDeclaration["scope"]>(scope: S) =>
    Object.freeze(
      declarations
        .filter((entry) => entry.scope === scope)
        .map(({ localId, version, access }) => Object.freeze({ localId, version, scope, access })),
    );
  const projectOperations = select("project");
  return {
    operations: select("thread"),
    ...(projectOperations.length > 0 && { projectOperations }),
  };
}

export const FEATURE_PLUGIN_API_VERSION = "1";

const FeatureToolMetadata = {
  localId: PluginOperationDeclaration.fields.localId.check(Schema.isMaxLength(32)),
  title: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(128)),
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
    /** Data commands cannot emit host intents or enqueue tasks. */
    effects: Schema.Literals(["data", "host"]),
  }),
]);
export type FeatureToolDeclaration = typeof FeatureToolDeclaration.Type;

export const FeaturePluginRelease = Schema.Struct({
  format: Schema.Literals([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
    27, 28, 29,
  ]),
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  hostApiVersion: ProviderPluginRelease.fields.hostApiVersion,
  effectVersion: ProviderPluginRelease.fields.effectVersion,
  reactVersion: ProviderPluginRelease.fields.effectVersion,
  operations: Schema.Array(PluginOperationDeclaration),
  contributions: Schema.Array(UiContributionDeclaration),
  artifacts: Schema.Struct({
    node: ProviderPluginRelease.fields.artifacts.fields.node,
    web: Schema.optionalKey(ProviderPluginRelease.fields.artifacts.fields.web),
  }),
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
    Schema.NonEmptyArray(FeatureThreadKindDeclaration).check(Schema.isMaxLength(32)),
  ),
  state: Schema.optionalKey(FeatureStateDeclaration),
  projectStorage: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProjectCollectionDeclaration).check(Schema.isMaxLength(16)),
  ),
  projectWorkers: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProjectWorkerDeclaration).check(Schema.isMaxLength(16)),
  ),
  domains: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureDomainDeclaration).check(Schema.isMaxLength(32)),
  ),
  tools: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureToolDeclaration).check(Schema.isMaxLength(32)),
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
});
export type FeaturePluginRelease = typeof FeaturePluginRelease.Type;

const SelectedFeaturePlugins = Schema.Array(
  Schema.Struct({ enabled: Schema.Boolean, release: FeaturePluginRelease }),
);

export const FeaturePluginSelection = Schema.Union([
  Schema.Struct({
    format: Schema.Literal(1),
    plugins: SelectedFeaturePlugins,
    defaultThreadPolicySelection: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    format: Schema.Literal(2),
    plugins: SelectedFeaturePlugins,
    defaultThreadPolicySelection: Schema.optionalKey(ThreadPolicySelection),
  }),
]);
export type FeaturePluginSelection = typeof FeaturePluginSelection.Type;

const decodeSelection = Schema.decodeUnknownSync(FeaturePluginSelection);
const equivalentThreadPolicySelection = Schema.toEquivalence(ThreadPolicySelection);

const webServices = <T extends { readonly token: { readonly target: string } }>(
  services: ReadonlyArray<T> | undefined,
): readonly [T, ...T[]] | undefined => {
  const web = services?.filter(({ token }) => token.target === "web");
  return web === undefined || web.length === 0 ? undefined : [web[0]!, ...web.slice(1)];
};

export function toFeatureUiRelease(release: FeaturePluginRelease): UiPluginRelease {
  const providedServices = webServices(release.providedServices);
  const requiredServices = webServices(release.requiredServices);
  const optionalServices = webServices(release.optionalServices);
  if (
    release.artifacts.web === undefined ||
    (release.contributions.length === 0 &&
      providedServices === undefined &&
      requiredServices === undefined &&
      optionalServices === undefined)
  )
    throw new Error("This feature release has no browser contributions or services.");
  return {
    format: 1,
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    reactVersion: release.reactVersion,
    contributions: release.contributions as UiPluginRelease["contributions"],
    artifacts: { web: release.artifacts.web },
    ...(providedServices === undefined ? {} : { providedServices }),
    ...(requiredServices === undefined ? {} : { requiredServices }),
    ...(optionalServices === undefined ? {} : { optionalServices }),
  };
}

export function validateDistributionThreadPolicy(selection: FeaturePluginSelection): void {
  const defaultPolicy = selection.defaultThreadPolicySelection;
  if (defaultPolicy === undefined) return;

  const builtin = BUILTIN_CHAT_POLICY_BINDING;
  if (defaultPolicy.kind.pluginId === builtin.kind.pluginId) {
    if (!equivalentThreadPolicySelection(defaultPolicy, builtin))
      throw new Error("The distribution's built-in thread policy is incompatible.");
    return;
  }
  const selected = selection.plugins.find(
    ({ enabled, release }) => enabled && release.pluginId === defaultPolicy.kind.pluginId,
  );
  const kind = selected?.release.threadKinds?.find(
    (kind) => kind.localId === defaultPolicy.kind.localId,
  );
  if (
    kind === undefined ||
    kind.contractVersion !== defaultPolicy.kind.contractVersion ||
    kind.configVersion !== defaultPolicy.configVersion
  )
    throw new Error("The distribution default requires an enabled compatible thread kind.");
}

export function decodeFeaturePluginSelection(input: unknown): FeaturePluginSelection {
  const selection = decodeSelection(input);
  if (
    selection.plugins.reduce(
      (count, { release }) =>
        count +
        (release.providedServices?.length ?? 0) +
        (release.requiredServices?.length ?? 0) +
        (release.optionalServices?.length ?? 0),
      0,
    ) > 256
  )
    throw new Error("A feature selection exceeds the declared service limit.");
  validateDistributionThreadPolicy(selection);
  if (
    selection.plugins.reduce((count, { release }) => count + (release.contexts?.length ?? 0), 0) >
    128
  )
    throw new Error("A feature selection exceeds the context contributor limit.");
  if (
    selection.plugins.reduce(
      (count, { release }) => count + (release.threadKinds?.length ?? 0),
      0,
    ) > 128
  )
    throw new Error("A feature selection exceeds the thread kind limit.");
  const pluginIds = new Set<string>();
  for (const { release } of selection.plugins) {
    validateFeatureReleaseState(release);
    if (pluginIds.has(release.pluginId)) {
      throw new Error(`Feature plugin '${release.pluginId}' has more than one selected release.`);
    }
    pluginIds.add(release.pluginId);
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
  decodeUiPluginSelection({
    format: 1,
    plugins: selection.plugins
      .filter(({ release }) => release.contributions.length > 0)
      .map(({ enabled, release }) => ({
        enabled,
        release: toFeatureUiRelease(release),
      })),
  });
  return selection;
}

export function validateFeatureReleaseState(release: FeaturePluginRelease): void {
  if (release.projectWorkers !== undefined && release.format < 27)
    throw new Error("Project workers require manifest format 27 or later.");
  const workerIds = new Set<string>();
  for (const worker of release.projectWorkers ?? []) {
    validateFeatureProjectWorkerDeclaration(worker);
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
    throw new Error("Feature manifest formats 1–5 require operations and browser contributions.");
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
    release.previews === undefined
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
  if (release.tools !== undefined) {
    if (release.format < 4) throw new Error("Feature tools require manifest format 4 or later.");
    const ids = new Set<string>();
    for (const tool of release.tools) {
      if (ids.has(tool.localId)) throw new Error("A feature tool is declared more than once.");
      if (tool.access === "read") {
        const operation = release.operations.find((entry) => entry.localId === tool.operationId);
        if (
          operation === undefined ||
          operation.scope !== "thread" ||
          operation.access !== tool.access
        )
          throw new Error("A feature tool declares an unavailable operation.");
      } else {
        if (release.format < 24)
          throw new Error("Feature command tools require manifest format 24 or later.");
        const command = release.domains
          ?.find((domain) => domain.localId === tool.domainId)
          ?.commands.find((command) => command.localId === tool.commandId);
        if (command === undefined || command.version !== tool.commandVersion)
          throw new Error("A feature tool declares an unavailable command version.");
      }
      ids.add(tool.localId);
    }
  }
  if (release.format >= 3) {
    if (release.format === 3 && (release.domains === undefined || release.domains.length === 0)) {
      throw new Error("Feature release format 3 requires domain declarations.");
    }
    const ids = new Set<string>();
    for (const domain of release.domains ?? []) {
      validateFeatureDomainDeclaration(domain);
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
    return;
  }
  if (release.domains !== undefined) {
    throw new Error("Feature domains require manifest format 3.");
  }
  if (release.format === 1) {
    if (release.state !== undefined) {
      throw new Error("Stateful feature releases require manifest format 2.");
    }
    return;
  }
  if (release.format !== 2 || release.state === undefined) {
    throw new Error("Feature release format 2 requires a state declaration.");
  }
  validateFeatureStateDeclaration(release.state);
}

export interface FeatureHostCompatibility {
  readonly hostApiVersion: string;
  readonly effectVersion: string;
}

export function validateFeatureReleaseCompatibility(
  release: FeaturePluginRelease,
  host: FeatureHostCompatibility,
): void {
  validateFeatureReleaseState(release);
  if (release.hostApiVersion !== host.hostApiVersion) {
    throw new Error(
      `Feature plugin '${release.pluginId}' requires a different feature API version.`,
    );
  }
  if (release.effectVersion !== host.effectVersion) {
    throw new Error(`Feature plugin '${release.pluginId}' requires a different Effect version.`);
  }
}

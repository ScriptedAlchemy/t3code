import {
  PluginOperationDeclaration,
  PluginPreviewError,
  type PluginOperationScope,
  type PluginOperationJson,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { FeatureOperation, FeaturePluginIdentity } from "./feature.ts";
import type { FeatureEvidence, FeatureEvidenceError } from "./featureEvidence.ts";
import type { FeatureProviderSelection } from "./featureGeneration.ts";
import {
  validateFeatureContextImplementation,
  type FeatureContextImplementation,
} from "./featureContext.ts";
import {
  FeaturePreviews,
  validateFeaturePreviewImplementation,
  type FeaturePreviewImplementation,
} from "./featurePreview.ts";
import { FeaturePluginRelease } from "./featureRelease.ts";
import {
  validateFeatureProjectWorkers,
  type FeatureProjectWorkerImplementation,
} from "./featureProjectWorkers.ts";
import {
  validateFeatureProjectCollections,
  type FeatureProjectCollectionImplementation,
  type FeatureProjectStorage,
} from "./featureProjectStorage.ts";
import {
  validateFeatureServiceImplementations,
  type FeatureServiceImplementation,
  type FeatureServiceInvocation,
  type FeatureServices,
} from "./featureServices.ts";
import {
  validateFeatureThreadKindImplementation,
  type FeatureThreadKindImplementation,
} from "./featureThreadPolicy.ts";
import {
  validateFeatureDomainImplementation,
  type FeatureDomainImplementation,
  type FeatureDomainSnapshot,
} from "./featureDomain.ts";
import {
  validateFeatureStateImplementation,
  type FeatureState,
  type FeatureStateImplementation,
} from "./featureState.ts";

export interface FeatureThreadContext extends PluginOperationScope {
  readonly projectTitle: string;
  readonly threadTitle: string;
}

export class FeatureDomainReadError extends Schema.TaggedError<
  FeatureDomainReadError,
  { readonly brand: unique symbol }
>()("FeatureDomainReadError", {
  reason: Schema.Literals(["unavailable", "incompatible", "internal"]),
}) {}

export class FeatureInvocation extends Context.Service<
  FeatureInvocation,
  {
    readonly scope: PluginOperationScope;
    readonly principal: { readonly sessionId: string };
    /** Active local delegation links, independent of display history and without message bodies. */
    readonly readDelegationLinks?: Effect.Effect<
      {
        readonly links: ReadonlyArray<{
          readonly threadId: PluginOperationScope["threadId"];
          readonly parentThreadId: PluginOperationScope["threadId"];
          readonly depth: number;
        }>;
        readonly partial: boolean;
      },
      FeatureDomainReadError
    >;
    readonly listPeers?: () => Effect.Effect<
      ReadonlyArray<{ readonly environmentId: string; readonly label: string }>,
      FeatureDomainReadError
    >;
    readonly readPeer?: (request: {
      readonly environmentId: string;
      readonly threadId: string;
      readonly toolId: string;
      readonly input: typeof PluginOperationJson.Type;
    }) => Effect.Effect<typeof PluginOperationJson.Type, FeatureDomainReadError>;
    /** Run an opted-in JSON read from this release in a local subagent's own scope. */
    readonly readDescendantTool?: (request: {
      readonly threadId: PluginOperationScope["threadId"];
      readonly toolId: string;
      readonly input: typeof PluginOperationJson.Type;
    }) => Effect.Effect<typeof PluginOperationJson.Type, FeatureDomainReadError>;
    /** Project-enabled generation choices for a feature with generation tasks. No provider call. */
    readonly generationModels?: Effect.Effect<
      ReadonlyArray<FeatureProviderSelection>,
      FeatureDomainReadError
    >;
    /** Runs a read in the thread's checkout or an authorized repository from its evidence. */
    readonly queryProjectWorker?: (
      workerId: string,
      resourceId: string,
      input: typeof PluginOperationJson.Type,
      repositoryId?: string,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureDomainReadError>;
    readonly readThreadContext: Effect.Effect<FeatureThreadContext>;
    readonly readDomainSnapshot: (
      domainId: string,
    ) => Effect.Effect<FeatureDomainSnapshot, FeatureDomainReadError>;
  }
>()("@t3tools/plugin-api/featureServer/FeatureInvocation") {}

export interface FeatureOperationHandler {
  readonly definition: FeatureOperation<unknown, unknown, unknown>;
  readonly handle: (
    input: unknown,
  ) => Effect.Effect<
    unknown,
    unknown,
    | FeatureInvocation
    | FeatureEvidence
    | FeatureServiceInvocation
    | FeaturePreviews
    | FeatureProjectStorage
    | Scope.Scope
  >;
}

export function implementFeatureOperation<
  Input,
  Output,
  Error,
  OperationScope extends PluginOperationDeclaration["scope"] = PluginOperationDeclaration["scope"],
>(
  definition: FeatureOperation<Input, Output, Error, OperationScope>,
  handle: (
    input: Input,
  ) => Effect.Effect<
    Output,
    Error | FeatureDomainReadError | PluginPreviewError | FeatureEvidenceError,
    | (NoInfer<OperationScope> extends "project"
        ? never
        : FeatureInvocation | FeatureEvidence | FeaturePreviews)
    | FeatureServiceInvocation
    | FeatureProjectStorage
    | Scope.Scope
  >,
): FeatureOperationHandler {
  return Object.freeze({
    definition,
    // The host decodes with this definition before entering the erased handler registry.
    handle: (input: unknown) => handle(input as Input),
  });
}

export interface ServerFeaturePlugin extends FeaturePluginIdentity {
  readonly target: "node";
  readonly state?: FeatureStateImplementation;
  readonly projectStorage?: ReadonlyArray<FeatureProjectCollectionImplementation>;
  readonly projectWorkers?: ReadonlyArray<FeatureProjectWorkerImplementation>;
  readonly domains?: ReadonlyArray<FeatureDomainImplementation>;
  readonly contexts?: ReadonlyArray<FeatureContextImplementation>;
  readonly threadKinds?: ReadonlyArray<FeatureThreadKindImplementation>;
  readonly providedServices?: ReadonlyArray<FeatureServiceImplementation>;
  readonly previews?: ReadonlyArray<FeaturePreviewImplementation>;
  readonly activate: Effect.Effect<
    ReadonlyArray<FeatureOperationHandler>,
    unknown,
    Scope.Scope | FeatureState | FeatureServices | FeatureProjectStorage
  >;
}

const ServerFeatureModule = Schema.Struct({
  featurePlugin: Schema.Struct({
    pluginId: FeaturePluginRelease.fields.pluginId,
    releaseId: FeaturePluginRelease.fields.releaseId,
    hostApiVersion: FeaturePluginRelease.fields.hostApiVersion,
    target: Schema.Literal("node"),
    state: Schema.optionalKey(Schema.Unknown),
    projectStorage: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    projectWorkers: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    domains: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    contexts: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    threadKinds: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    providedServices: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    previews: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    activate: Schema.declare((value): value is ServerFeaturePlugin["activate"] =>
      Effect.isEffect(value),
    ),
  }),
});
const decodeServerModule = Schema.decodeUnknownSync(ServerFeatureModule);

export function validateServerFeaturePluginIdentity(
  module: unknown,
  release: FeaturePluginRelease,
): ServerFeaturePlugin {
  const { featurePlugin } = decodeServerModule(module);
  if (
    featurePlugin.pluginId !== release.pluginId ||
    featurePlugin.releaseId !== release.releaseId ||
    featurePlugin.hostApiVersion !== release.hostApiVersion
  ) {
    throw new Error(`Feature plugin '${release.pluginId}' exported a different release.`);
  }
  const {
    projectStorage: exportedProjectStorage,
    projectWorkers: exportedProjectWorkers,
    domains: exportedDomains,
    contexts: exportedContexts,
    threadKinds: exportedThreadKinds,
    providedServices: exportedServices,
    previews: exportedPreviews,
    ...base
  } = featurePlugin;
  const projectStorage = validateFeatureProjectCollections(
    exportedProjectStorage,
    release.projectStorage,
  );
  const projectWorkers = validateFeatureProjectWorkers(
    exportedProjectWorkers,
    release.projectWorkers,
  );
  const providedServices = validateFeatureServiceImplementations(
    exportedServices,
    release.providedServices,
    "node",
  );
  if ((release.threadKinds?.length ?? 0) !== (exportedThreadKinds?.length ?? 0))
    throw new Error("A feature exported a different thread kind catalog.");
  const threadKinds = release.threadKinds?.map((declaration, index) =>
    validateFeatureThreadKindImplementation(exportedThreadKinds![index], declaration),
  );
  if ((release.contexts?.length ?? 0) !== (exportedContexts?.length ?? 0))
    throw new Error("A feature exported a different context catalog.");
  const contexts = release.contexts?.map((declaration, index) =>
    validateFeatureContextImplementation(exportedContexts![index], declaration),
  );
  if (release.domains === undefined && exportedDomains !== undefined) {
    throw new Error("A feature exported undeclared domains.");
  }
  if (release.domains !== undefined && exportedDomains?.length !== release.domains.length) {
    throw new Error("A feature exported a different domain catalog.");
  }
  const domains = release.domains?.map((declaration, index) =>
    validateFeatureDomainImplementation(exportedDomains![index], declaration),
  );
  if ((release.previews?.length ?? 0) !== (exportedPreviews?.length ?? 0))
    throw new Error("A feature exported a different preview catalog.");
  const previews = release.previews?.map((declaration, index) =>
    validateFeaturePreviewImplementation(exportedPreviews![index], declaration),
  );
  const validated = {
    ...base,
    ...(projectStorage.length === 0 ? {} : { projectStorage }),
    ...(projectWorkers === undefined ? {} : { projectWorkers }),
    ...(domains === undefined ? {} : { domains }),
    ...(contexts === undefined ? {} : { contexts }),
    ...(threadKinds === undefined ? {} : { threadKinds }),
    ...(providedServices.length === 0 ? {} : { providedServices }),
    ...(previews === undefined ? {} : { previews }),
  };
  if (release.state === undefined) {
    if (featurePlugin.state !== undefined) {
      throw new Error("A stateless release exported an undeclared state implementation.");
    }
    const { state: _, ...stateless } = validated;
    return stateless;
  }
  return {
    ...validated,
    state: validateFeatureStateImplementation(featurePlugin.state, release.state),
  };
}

const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(value),
);
const Handler = Schema.Struct({
  definition: Schema.Struct({
    ...PluginOperationDeclaration.fields,
    input: Codec,
    output: Codec,
    error: Codec,
  }),
  handle: Schema.declare((value): value is FeatureOperationHandler["handle"] =>
    Predicate.isFunction(value),
  ),
});
const decodeHandlers = Schema.decodeUnknownSync(Schema.Array(Handler));

export function validateFeatureOperationHandlers(
  input: unknown,
  release: FeaturePluginRelease,
): ReadonlyArray<FeatureOperationHandler> {
  const handlers = decodeHandlers(input);
  if (handlers.length !== release.operations.length) {
    throw new Error("A feature activation returned a different operation catalog.");
  }
  const seen = new Set<string>();
  for (const { definition } of handlers) {
    const declaration = release.operations.find((entry) => entry.localId === definition.localId);
    if (
      seen.has(definition.localId) ||
      !declaration ||
      declaration.version !== definition.version ||
      declaration.scope !== definition.scope ||
      declaration.access !== definition.access
    ) {
      throw new Error("A feature activation returned an undeclared or duplicate operation.");
    }
    seen.add(definition.localId);
  }
  return handlers;
}

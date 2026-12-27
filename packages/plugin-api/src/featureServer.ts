import type {
  ExternalHistoryError,
  ExternalHistoryRequest,
  ExternalHistoryResponse,
} from "@t3tools/contracts/externalHistory";
import type { ProviderNativeHistory } from "@t3tools/provider-core/server/nativeHistory";
import type {
  ModelEvaluationGuidance,
  ModelEvaluationRecord,
} from "@t3tools/contracts/modelEvaluation";
import type { PluginPreviewError } from "@t3tools/contracts/pluginPreview";
import {
  FeatureOperationDeclaration,
  type PluginOperationJson,
  type PluginOperationScope,
} from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { FeatureOperation, FeatureOperationScope, FeaturePluginIdentity } from "./feature.ts";
import type {
  FeatureEvidence,
  FeatureEvidenceError,
  FeatureProjectEvidence,
} from "./featureEvidence.ts";
import type { FeatureProviderSelection } from "./featureGeneration.ts";
import {
  validateFeaturePreviewImplementation,
  type FeaturePreviewImplementation,
  type FeaturePreviews,
} from "./featurePreview.ts";
import {
  validateFeatureContextImplementation,
  type FeatureContextImplementation,
} from "./featureContext.ts";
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
  validateFeatureProjectCollections,
  type FeatureProjectCollectionImplementation,
  type FeatureProjectStorage,
} from "./featureProjectStorage.ts";
import {
  validateFeatureProjectWorkers,
  type FeatureProjectWorkerError,
  type FeatureProjectWorkerImplementation,
} from "./featureProjectWorkers.ts";
import type { FeaturePluginRelease } from "./featureRelease.ts";
import {
  validateFeatureServiceImplementations,
  type FeatureServiceImplementation,
  type FeatureServiceInvocation,
  type FeatureServices,
} from "./featureServices.ts";
import {
  validateFeatureStateImplementation,
  type FeatureState,
  type FeatureStateImplementation,
} from "./featureState.ts";
import { ProviderPluginRelease } from "./release.ts";

export interface FeatureThreadContext extends PluginOperationScope {
  readonly projectTitle: string;
  readonly threadTitle: string;
}

export interface FeatureCheckout {
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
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
    readonly readThreadContext: Effect.Effect<FeatureThreadContext>;
    readonly readDomainSnapshot: (
      domainId: string,
    ) => Effect.Effect<FeatureDomainSnapshot, FeatureDomainReadError>;
    readonly checkout?: FeatureCheckout;
    /** Active local delegation links without task prompts or results. */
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
    /** Available only during a local call with an authorized peer transport. */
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
    /** Project-enabled choices for declared generation tasks. Listing does not dispatch a model. */
    readonly generationModels?: Effect.Effect<
      ReadonlyArray<FeatureProviderSelection>,
      FeatureDomainReadError
    >;
    /** Provided only when the host authorizes a read in a descendant's own scope. */
    readonly readDescendantTool?: (request: {
      readonly threadId: PluginOperationScope["threadId"];
      readonly toolId: string;
      readonly input: typeof PluginOperationJson.Type;
    }) => Effect.Effect<typeof PluginOperationJson.Type, FeatureDomainReadError>;
    /**
     * Queries a project worker in the thread's checkout, or in a repository the host registered
     * for this thread. The host rechecks the checkout after the reply and refuses a changed one.
     */
    readonly queryProjectWorker?: (
      workerId: string,
      resourceId: string,
      input: typeof PluginOperationJson.Type,
      repositoryId?: string,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureProjectWorkerError>;
  }
>()("@t3tools/plugin-api/featureServer/FeatureInvocation") {}

/**
 * The companion an operator approved for this feature, as its host stores it. The host checks the
 * manifest against the pin. The plugin must verify every file it runs against that manifest.
 */
export interface FeatureCompanionFiles {
  readonly manifestPath: string;
  /** Holds `inventory.json` and `files/`. */
  readonly directory: string;
  /** The operator's pin. It is never derived from the files. */
  readonly manifestSha256: string;
}

/** Available during activation. Undefined unless the host has an approved companion. */
export class FeatureCompanion extends Context.Reference<FeatureCompanionFiles | undefined>(
  "@t3tools/plugin-api/featureServer/FeatureCompanion",
  { defaultValue: () => undefined },
) {}

export interface FeatureOperationHandler {
  readonly definition: FeatureOperation<unknown, unknown, unknown>;
  readonly handle: (
    input: unknown,
  ) => Effect.Effect<unknown, unknown, FeatureOperationServices<FeatureOperationScope>>;
}

/**
 * Every scope reads its own part of the declared collections: a thread and its project share one, and
 * the environment has another. With `projectThreads`, threads and projects also read project
 * evidence. Only a thread operation receives thread context and evidence. A project operation has no
 * implicit thread or checkout, and an environment operation has no project either.
 */
export type FeatureOperationServices<OperationScope extends FeatureOperationScope> =
  | ([OperationScope] extends ["project" | "environment"]
      ? never
      : FeatureInvocation | FeatureEvidence | FeaturePreviews)
  | ([OperationScope] extends ["environment"] ? never : FeatureProjectEvidence)
  | FeatureProjectStorage
  | FeatureServiceInvocation
  | Scope.Scope;

export function implementFeatureOperation<
  Input,
  Output,
  Error,
  OperationScope extends FeatureOperationScope = FeatureOperationScope,
>(
  definition: FeatureOperation<Input, Output, Error, OperationScope>,
  handle: (
    input: Input,
  ) => Effect.Effect<
    Output,
    Error | FeatureDomainReadError | FeatureEvidenceError | PluginPreviewError,
    FeatureOperationServices<NoInfer<OperationScope>>
  >,
): FeatureOperationHandler {
  return Object.freeze({
    definition,
    // The host decodes with this definition before entering the erased handler registry.
    handle: (input: unknown) => handle(input as Input),
  });
}

export type HistoryQuery = Extract<ExternalHistoryRequest, { operation: "search" }>;
export type HistoryPage = Extract<ExternalHistoryResponse, { operation: "search" }>;
export type HistoryFailure = Pick<ExternalHistoryError, "reason">;

/** One invocation, one authorized provider home. No paths, provider configuration or raw files. */
export interface HistoryTranscript {
  readonly key: string;
  readonly mightMention: Effect.Effect<boolean>;
  readonly load: Effect.Effect<
    | {
        readonly title: string;
        readonly version: string;
        readonly items: ReadonlyArray<{
          readonly id: string;
          readonly role: "user" | "assistant" | "tool";
          readonly text: string;
        }>;
      }
    | undefined,
    HistoryFailure
  >;
}

export interface HistorySearch {
  readonly local: (
    input: HistoryQuery,
    transcripts: ReadonlyArray<HistoryTranscript>,
  ) => Effect.Effect<HistoryPage, HistoryFailure>;
  readonly native: (
    input: HistoryQuery,
    reader: {
      readonly list: (
        archived: boolean,
        cursor: string | null,
      ) => ReturnType<ProviderNativeHistory["list"]>;
      readonly items: (
        threadId: string,
        cursor: string | null,
      ) => ReturnType<ProviderNativeHistory["items"]>;
    },
  ) => Effect.Effect<HistoryPage, HistoryFailure>;
}

/**
 * Reads the saved histories as an authorized client does, with the same opt-in, ownership and digest
 * checks. Source labels carry no paths. Set only for an environment operation of a release that
 * declares `historySearch`, and only until that operation ends.
 */
export class FeatureHistory extends Context.Reference<
  | ((request: ExternalHistoryRequest) => Effect.Effect<ExternalHistoryResponse, HistoryFailure>)
  | undefined
>("@t3tools/plugin-api/featureServer/FeatureHistory", { defaultValue: () => undefined }) {}

const Evaluation = Schema.Struct({
  rubricVersion: Schema.NonEmptyString.check(Schema.isMaxLength(64)),
  rubric: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
  summarize: Schema.declare(
    (
      value,
    ): value is (records: readonly ModelEvaluationRecord[]) => readonly ModelEvaluationGuidance[] =>
      Predicate.isFunction(value),
  ),
});
export type FeatureModelEvaluation = typeof Evaluation.Type;

export interface ServerFeaturePlugin extends FeaturePluginIdentity {
  readonly target: "node";
  readonly modelEvaluation?: FeatureModelEvaluation;
  /** Convert host-supplied legacy settings to local role IDs. Undefined leaves the import pending. */
  readonly parseLegacyModels?: (
    text: string,
    declared: ReadonlySet<string>,
  ) =>
    | {
        readonly choices: Readonly<
          Record<
            string,
            ReadonlyArray<
              | { readonly kind: "inherit" }
              | {
                  readonly kind: "model";
                  readonly selection: {
                    readonly instanceId: string;
                    readonly model: string;
                    readonly options?: ReadonlyArray<{
                      readonly id: string;
                      readonly value: string | boolean;
                    }>;
                  };
                }
            >
          >
        >;
        readonly preferences: string;
      }
    | { readonly invalidLine: number }
    | undefined;
  readonly historySearch?: HistorySearch;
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
    pluginId: ProviderPluginRelease.fields.pluginId,
    releaseId: ProviderPluginRelease.fields.releaseId,
    hostApiVersion: ProviderPluginRelease.fields.hostApiVersion,
    target: Schema.Literal("node"),
    modelEvaluation: Schema.optionalKey(Evaluation),
    parseLegacyModels: Schema.optionalKey(
      Schema.declare((value): value is NonNullable<ServerFeaturePlugin["parseLegacyModels"]> =>
        Predicate.isFunction(value),
      ),
    ),
    historySearch: Schema.optionalKey(
      Schema.Struct({
        local: Schema.declare(
          (value): value is HistorySearch["local"] => typeof value === "function",
        ),
        native: Schema.declare(
          (value): value is HistorySearch["native"] => typeof value === "function",
        ),
      }),
    ),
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

function validateCatalog<Declaration, Implementation>(
  name: string,
  values: ReadonlyArray<unknown> | undefined,
  declarations: ReadonlyArray<Declaration> | undefined,
  validate: (value: unknown, declaration: Declaration) => Implementation,
) {
  if (values === undefined && declarations === undefined) return undefined;
  if (!values || !declarations || values.length !== declarations.length)
    throw new Error(`A feature exported a different ${name} catalog.`);
  return Object.freeze(
    declarations.map((declaration, index) => validate(values[index], declaration)),
  );
}

export function validateServerFeaturePluginIdentity(
  module: unknown,
  release: FeaturePluginRelease,
): ServerFeaturePlugin {
  const {
    featurePlugin: {
      projectWorkers: workerValues,
      projectStorage: collectionValues,
      domains: domainValues,
      contexts: contextValues,
      threadKinds: threadKindValues,
      providedServices: serviceValues,
      previews: previewValues,
      state,
      ...featurePlugin
    },
  } = decodeServerModule(module);
  if (
    featurePlugin.pluginId !== release.pluginId ||
    featurePlugin.releaseId !== release.releaseId ||
    featurePlugin.hostApiVersion !== release.hostApiVersion
  ) {
    throw new Error(`Feature plugin '${release.pluginId}' exported a different release.`);
  }
  if ((release.historySearch !== undefined) !== (featurePlugin.historySearch !== undefined)) {
    throw new Error("Feature history search does not match its declaration.");
  }
  if ((release.modelEvaluation !== undefined) !== (featurePlugin.modelEvaluation !== undefined))
    throw new Error("The feature exported a different model evaluation capability.");
  if (release.state === undefined && state !== undefined) {
    throw new Error("A stateless release exported an undeclared state implementation.");
  }
  const projectWorkers = validateFeatureProjectWorkers(workerValues, release.projectWorkers);
  const projectStorage = validateFeatureProjectCollections(
    collectionValues,
    release.projectStorage,
  );
  const domains = validateCatalog(
    "domain",
    domainValues,
    release.domains,
    validateFeatureDomainImplementation,
  );
  const contexts = validateCatalog(
    "context",
    contextValues,
    release.contexts,
    validateFeatureContextImplementation,
  );
  const threadKinds = validateCatalog(
    "thread kind",
    threadKindValues,
    release.threadKinds,
    validateFeatureThreadKindImplementation,
  );
  const previews = validateCatalog(
    "preview",
    previewValues,
    release.previews,
    validateFeaturePreviewImplementation,
  );
  const providedServices = validateFeatureServiceImplementations(
    serviceValues,
    release.providedServices,
    "node",
  );
  return {
    ...featurePlugin,
    ...(projectWorkers && { projectWorkers }),
    ...(projectStorage.length > 0 && { projectStorage }),
    ...(domains && { domains }),
    ...(contexts && { contexts }),
    ...(threadKinds && { threadKinds }),
    ...(previews && { previews }),
    ...(providedServices.length > 0 && { providedServices }),
    ...(release.state && { state: validateFeatureStateImplementation(state, release.state) }),
  };
}

const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(value),
);
const Handler = Schema.Struct({
  definition: Schema.Struct({
    ...FeatureOperationDeclaration.fields,
    requiresCheckout: Schema.optionalKey(Schema.Literal(true)),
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
      declaration.access !== definition.access ||
      // Only a thread operation has a checkout to bind.
      (definition.scope !== "thread" && definition.requiresCheckout !== undefined)
    ) {
      throw new Error("A feature activation returned an undeclared or duplicate operation.");
    }
    seen.add(definition.localId);
  }
  return handlers;
}

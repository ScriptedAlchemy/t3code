import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import { PluginPreviewError } from "@t3tools/contracts/pluginPreview";
import type { PluginSettingsPageFields } from "@t3tools/contracts/pluginScreens";
import {
  FEATURE_PLUGIN_START_LIMIT_MS,
  FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
  PLUGIN_NAVIGATION_SEARCH_PAGE_LIMIT,
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  fitsPluginOperation,
  PluginCommandError,
  PluginOperationError,
  PluginOperationInput,
  PluginOperationJson,
  PluginSubscriptionError,
  PluginSubscriptionInput,
  PluginProjectCollectionWatchInput,
  type PluginProjectCollectionWatchFrame,
  type PluginSubscriptionDeclaration,
  type PluginSubscriptionFrame,
  type PluginOperationResult,
  type PluginOperationScope,
  type PluginEnvironmentScope,
  type PluginProjectScope,
  type ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import type { ThreadKindIdentity } from "@t3tools/contracts/threadPolicy";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  FeatureEvidence,
  FeatureEvidenceError,
  FeatureProjectEvidence,
} from "@t3tools/plugin-api/feature-evidence";
import { FeaturePreviews as PublicFeaturePreviews } from "@t3tools/plugin-api/feature-preview";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import {
  FEATURE_PLUGIN_API_VERSION,
  decodeFeaturePluginSelection,
  type FeatureNativeInputDeclaration,
  type FeaturePluginSelection,
  projectServerFeatures,
  isHostedFeatureRelease,
  validateFeatureReleaseCompatibility,
  type FeaturePluginRelease,
  uiContributionId,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureCompanion,
  type FeatureCompanionFiles,
  FeatureDomainReadError,
  FeatureHistory,
  FeatureHostResources,
  type FeatureHostLoad,
  FeatureInvocation,
  validateFeatureOperationHandlers,
  type HistorySearch,
  validateServerFeaturePluginIdentity,
  type FeatureOperationHandler,
  type FeatureOperationServices,
} from "@t3tools/plugin-api/feature-server";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  featureServiceKey,
  resolveFeatureService,
  type FeatureServiceDefinition,
  type FeatureServiceToken,
  FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import { FeatureState, type FeatureStateSnapshot } from "@t3tools/plugin-api/feature-state";
import {
  featureInstallationRoot,
  readFeatureCompanionPins,
  readFeatureInstallation,
  resolveFeatureCompanion,
  readFeaturePin,
  type FeatureInstallation,
} from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as ServerConfig from "../config.ts";
import { companionProblem } from "./FeaturePluginInstaller.ts";
import * as FeatureTaskResources from "./FeatureTaskResources.ts";
import { serveInstalledNode } from "./installedNodeArtifacts.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import type { HostPressureKind } from "@t3tools/contracts/resourceTelemetry";
import { IssueService } from "../issue/IssueService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { FeatureProviders } from "../textGeneration/FeatureProviders.ts";
import { readGenerationModels } from "./FeatureGenerationModels.ts";
import { readOpenIssues, verifyAdmittedProject } from "./FeatureOpenIssues.ts";
import { readOpenPullRequests } from "./FeatureOpenPullRequests.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderDriverCatalog from "../provider/ProviderDriverCatalog.ts";
import { loadNodePluginArtifact, validateNodePluginArtifact } from "./nodeArtifact.ts";
import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import { EvaluationPlugin } from "../modelEvaluations/EvaluationPlugin.ts";
import * as AgentCommands from "./AgentCommands.ts";
import { ContextRegistry } from "./ContextRegistry.ts";
import { ContextDeliveryStore } from "./ContextDeliveryStore.ts";
import { DomainCommit } from "./DomainCommit.ts";
import { TaskRegistry } from "./TaskRegistry.ts";
import * as ThreadPolicyContinuationStore from "./ThreadPolicyContinuationStore.ts";
import * as ThreadPolicyRouting from "./ThreadPolicyRouting.ts";
import { copyThreadKindDeclaration, ThreadPolicyRegistry } from "./ThreadPolicyRegistry.ts";
import { registerFeatureContributions, type ReadDomain } from "./FeatureContributions.ts";
import { freezeDecodedInput } from "./DomainPlanner.ts";
import { DomainRegistry } from "./DomainRegistry.ts";
import { DomainStore } from "./DomainStore.ts";
import { subscribeFeatureDomain, subscribeProjectCollection } from "./FeatureSubscriptions.ts";
import {
  FeatureEvidenceHost,
  unavailableEvidence,
  unavailableProjectEvidence,
} from "./FeatureEvidenceHost.ts";
import * as IntelligencePlugins from "./IntelligencePlugins.ts";
import * as FeaturePreviews from "./FeaturePreviews.ts";
import * as PluginDataTools from "./PluginDataTools.ts";
import {
  acquireFeatureServices,
  bindFeatureServices,
  hostTracingContext,
  type ServiceProvider,
} from "./FeatureServiceBindings.ts";
import {
  FeatureProjectStorageStore,
  ProjectStorageObservation,
  unavailableProjectStorage,
  type ProjectStorageBinding,
} from "./FeatureProjectStorageStore.ts";
import { FinalizationContributions } from "./FinalizationContributions.ts";
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as NativeInputAccess from "./NativeInputAccess.ts";
import * as ProjectWorkers from "./FeatureProjectWorkers.ts";
import {
  makeProjectFolderRead,
  makeProjectWorkerQueries,
  makeProjectWorktreeQueries,
  makeThreadWorkerQuery,
} from "./FeatureWorkerInvocation.ts";
import { authorizeWorkerRead } from "./FeatureWorkerAncestry.ts";
import {
  sameAdmittedThread,
  type AdmissionThread,
  type WorkerOperationRef,
} from "./featureWorkerReadAdmission.ts";
import {
  compileFeatureTools,
  makeToolDispatch,
  type FeatureToolBinding,
  type FeatureToolInput,
  type ToolDispatch,
} from "./FeatureToolDispatch.ts";

export type { FeatureToolBinding } from "./FeatureToolDispatch.ts";

/** How often the saved selection is read while Settings offers to start a failed plugin again. */
const RETRY_SELECTION_POLL_MS = 2_000;
const MAX_DESCENDANT_DEPTH = 16;
const MAX_DELEGATION_LINKS = 1024;

export interface FeaturePrincipal {
  readonly nativeInput?: FeaturePreviews.NativeInputCaller;
  readonly sessionId: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export class FeaturePluginSelectionError extends Schema.TaggedError<FeaturePluginSelectionError>()(
  "FeaturePluginSelectionError",
  { cause: Schema.Defect() },
) {}

class FeatureActivationError extends Schema.TaggedError<FeatureActivationError>()(
  "FeatureActivationError",
  { cause: Schema.Defect() },
) {}

const isFeatureActivationError = Schema.is(FeatureActivationError);
const isProjectWorkersError = Schema.is(ProjectWorkers.ProjectWorkersError);
const isResourceError = Schema.is(FeatureResourceError);
const isUnavailable = Schema.is(Schema.Struct({ reason: Schema.Literal("unavailable") }));

/** Only host-owned codes. A plugin's own error can carry private details. */
function unavailableReason(cause: Cause.Cause<unknown>): string {
  const pending: unknown[] = cause.reasons.flatMap((reason) =>
    Cause.isFailReason(reason) ? [reason.error] : [],
  );
  for (const error of pending) {
    if (Cause.isTimeoutError(error)) return "startup-timeout";
    if (isResourceError(error)) return `worker-resource-${error.code}`;
    if (isFeatureActivationError(error)) pending.push(error.cause);
    else if (isProjectWorkersError(error)) {
      if (error.cause === undefined) return `project-workers-${error.reason}`;
      pending.push(error.cause);
    }
  }
  return "activation-failed";
}

class FeatureHandlerError extends Schema.TaggedError<FeatureHandlerError>()("FeatureHandlerError", {
  cause: Schema.Defect(),
}) {}

type HistoryQueryRunner = NonNullable<Context.Service.Shape<typeof FeatureHistory>>;

export interface BoundRepository {
  readonly id: string;
  readonly name: string;
  readonly root: string;
}

export interface BoundRepositories {
  readonly worktrees?: ReturnType<typeof makeProjectWorktreeQueries>;
  readonly resolveWorktree?: (id: string) => Effect.Effect<string | undefined, FeatureServiceError>;
  /** The base for project-relative checkpoint paths in this thread. */
  readonly checkoutPath: string;
  /** All of them, or the one an id still selects. */
  readonly list: (
    repositoryId?: string,
  ) => Effect.Effect<ReadonlyArray<BoundRepository>, FeatureServiceError>;
  /** The ones to choose from when the default folder is in no Git repository, else undefined. */
  readonly choices: Effect.Effect<ReadonlyArray<BoundRepository> | undefined, FeatureServiceError>;
  readonly query: (
    workerId: string,
    resourceId: string,
    input: unknown,
    repositoryId: string,
  ) => Effect.Effect<Schema.Json, FeatureServiceError>;
}

type CodeProvider = Pick<PluginOperationInput, "pluginId" | "releaseId" | "generation">;

export class FeatureRuntime extends Context.Service<
  FeatureRuntime,
  ToolDispatch & {
    readonly historySearch?: () => HistorySearch | undefined;
    /** The history service depends on this runtime, so it supplies its reader once it has started. */
    readonly bindHistory?: (query: HistoryQueryRunner) => void;
    readonly catalog: ReadonlyArray<ServerFeaturePlugin>;
    /** For server-owned callers only. The plugin and service are fixed by the caller, never RPC input. */
    readonly invokeEnvironmentService?: <I, O, E>(
      pluginId: string,
      localId: string,
      definition: FeatureServiceDefinition<I, O, E>,
      input: I,
    ) => Effect.Effect<O, E | FeatureServiceError>;
    /** The running plugins that provide a service, in a stable order. */
    readonly environmentServiceProviders?: (
      token: FeatureServiceToken,
    ) => ReadonlyArray<{ readonly pluginId: string; readonly localId: string }>;
    /** Declared by the selection, whether or not its code could load. */
    readonly distributionThreadPolicyDefault?: ThreadKindIdentity;
    /** The current catalog, then each one that replaces it when a slow plugin settles. */
    readonly catalogChanges: Stream.Stream<ReadonlyArray<ServerFeaturePlugin>>;
    /** Starts a plugin whose attempt failed once more. The host never does so by itself. */
    readonly retry: (pluginId: string) => Effect.Effect<"started" | "changed" | "unavailable">;
    /**
     * Whether a new thread can use the declared default now. Undefined while its plugin is still
     * starting. It changes only with the plugin's catalog entry, so read it on `catalogChanges`.
     */
    readonly distributionThreadPolicyDefaultAvailable: Effect.Effect<boolean | undefined>;
    readonly invoke: (
      input: PluginOperationInput,
      principal: FeaturePrincipal,
    ) => Effect.Effect<PluginOperationResult, PluginOperationError>;
    readonly queryProjectRoot: (
      provider: CodeProvider,
      scope: PluginProjectScope,
      principal: FeaturePrincipal,
      isSessionCurrent: Effect.Effect<boolean>,
      workerId: string,
      resourceId: string,
      input: unknown,
    ) => Effect.Effect<Schema.Json, FeatureServiceError>;
    /**
     * The repositories registered for a project, or for a thread when the scope names one. An id
     * from one scope selects nothing in another.
     */
    readonly bindRepositories: (
      provider: CodeProvider,
      scope: {
        readonly environmentId: EnvironmentId;
        readonly projectId: ProjectId;
        readonly threadId?: ThreadId | undefined;
      },
      principal: FeaturePrincipal,
      isSessionCurrent: Effect.Effect<boolean>,
    ) => Effect.Effect<BoundRepositories, FeatureServiceError>;
    readonly subscribe: (
      input: PluginSubscriptionInput,
      principal: FeaturePrincipal,
    ) => Stream.Stream<PluginSubscriptionFrame, PluginSubscriptionError>;
    readonly watchProjectCollection: (
      input: PluginProjectCollectionWatchInput,
      principal: FeaturePrincipal,
    ) => Stream.Stream<PluginProjectCollectionWatchFrame, PluginSubscriptionError>;
    /** Folders of this project that plugins are refused until someone repairs them. */
    readonly refusedFolders: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("t3/plugins/FeatureRuntime") {}

const noRefusedFolders = Effect.fn("FeatureRuntime.refusedFolders")(
  (): Effect.Effect<ReadonlyArray<string>> => Effect.succeed([]),
);

export type FeatureRemoteLoader = (release: FeaturePluginRelease) => Promise<unknown>;

const loadRemote: FeatureRemoteLoader = async (release) => {
  const { featureNodeShares } = await import("./featureShares.ts");
  return loadNodePluginArtifact(
    { pluginId: release.pluginId, releaseId: release.releaseId, artifact: release.artifacts.node },
    featureNodeShares,
  );
};

const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const decodeUnboundedJson = Schema.decodeUnknownEffect(Schema.Json);
const decodeRequest = Schema.decodeUnknownEffect(PluginOperationInput);
const isRequestId = Schema.is(PluginOperationInput.fields.requestId);
const decodeSelectionJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isPluginOperationError = Schema.is(PluginOperationError);
const isFeatureDomainReadError = Schema.is(FeatureDomainReadError);
const isEvidenceError = Schema.is(FeatureEvidenceError);
const decodeSubscription = Schema.decodeUnknownEffect(PluginSubscriptionInput);
const isSubscriptionError = Schema.is(PluginSubscriptionError);
const isPluginPreviewError = Schema.is(PluginPreviewError);
const previewsUnavailable = PublicFeaturePreviews.of({
  open: Effect.fn("PublicFeaturePreviews.open")(() =>
    Effect.fail(new PluginPreviewError({ code: "unavailable" })),
  ),
  observe: Effect.fn("PublicFeaturePreviews.observe")(() =>
    Effect.fail(new PluginPreviewError({ code: "unavailable" })),
  ),
  end: Effect.fn("PublicFeaturePreviews.end")(() =>
    Effect.fail(new PluginPreviewError({ code: "unavailable" })),
  ),
});

function compileOperation(handler: FeatureOperationHandler) {
  return {
    input: handler.definition.input,
    output: handler.definition.output,
    version: handler.definition.version,
    scope: handler.definition.scope,
    requiresCheckout: handler.definition.requiresCheckout,
    handle: handler.handle,
    decode: Schema.decodeUnknownEffect(handler.definition.input),
    encode: Schema.encodeEffect(handler.definition.output),
    encodeError: Schema.encodeEffect(handler.definition.error),
  };
}

interface Activation {
  /** What the running release declares. Its operations need the Mac's access and a user's request. */
  readonly nativeInput?: FeatureNativeInputDeclaration | undefined;
  readonly commands?: AgentCommands.StagedCommands | undefined;
  readonly historySearch?: HistorySearch;
  readonly hostResources?: boolean;
  readonly releaseId: string;
  readonly generation: string;
  readonly scope: Scope.Closeable;
  readonly operations: ReadonlyMap<string, ReturnType<typeof compileOperation>>;
  readonly queryWorker: ProjectWorkers.QueryProjectWorker | undefined;
  readonly projectStorage?: ProjectStorageBinding;
  readonly watchedCollections?: NonNullable<ServerFeaturePlugin["projectStorageWatch"]>;
  readonly readDomain?: ReadDomain;
  readonly openIssues?: boolean;
  readonly openPullRequests?: boolean;
  readonly projectWorktrees?: boolean;
  readonly projectFolder?: boolean;
  readonly hasGenerationTasks?: boolean;
  readonly subscriptions?: ReadonlyMap<string, PluginSubscriptionDeclaration>;
  readonly bindEvidence?: (
    scope: PluginOperationScope,
    isCurrent: Effect.Effect<boolean>,
    checkpointFiles?: boolean,
  ) => FeatureEvidence["Service"];
  readonly bindProjectEvidence?: (
    projectId: ProjectId,
    isCurrent: Effect.Effect<boolean>,
  ) => FeatureProjectEvidence["Service"];
}

/**
 * Verified resource directories by plugin. External host fixtures provide the same roots as the installer.
 * @public
 */
export class FeatureResourceRoots extends Context.Reference<ReadonlyMap<string, string>>(
  "t3/plugins/FeatureRuntime/FeatureResourceRoots",
  { defaultValue: () => new Map() },
) {}

/** What an activating plugin gets, and what to tell the operator when it cannot start. */
export interface FeatureCompanionLookup {
  readonly files?: FeatureCompanionFiles;
  /** Why there is no companion to give. */
  readonly problem?: string | undefined;
  /** What to say if the plugin finds the companion's files damaged. */
  readonly repair?: string | undefined;
}
export class FeatureCompanions extends Context.Reference<
  (pluginId: string) => Effect.Effect<FeatureCompanionLookup>
>("t3/plugins/FeatureRuntime/FeatureCompanions", {
  defaultValue: () => () => Effect.succeed({}),
}) {}

/**
 * Installed plugins selected on whose verified code is unavailable. Their persisted, unchanged
 * finalizations keep scheduling. Their tasks wait for a live registration.
 * @public
 */
export class CodeUnavailableFeatures extends Context.Reference<ReadonlySet<string>>(
  "t3/plugins/FeatureRuntime/CodeUnavailableFeatures",
  { defaultValue: () => new Set() },
) {}

/**
 * Whether the saved selection still holds the release this host started with. A plugin that was
 * disabled, updated or removed while it was starting must not appear afterwards.
 * @public
 */
export class FeatureSelectionCheck extends Context.Reference<
  (pluginId: string) => Effect.Effect<boolean>
>("t3/plugins/FeatureRuntime/FeatureSelectionCheck", {
  defaultValue: () => () => Effect.succeed(true),
}) {}

/** Releases carry no name of their own, so use what the plugin calls its page or panel. */
function featureTitle({ contributions }: FeaturePluginRelease): { readonly title?: string } {
  const titled =
    contributions.find(({ kind }) => kind === "navigation.page") ??
    contributions.find(({ kind }) => kind === "workspace.panel");
  return titled && "title" in titled ? { title: titled.title } : {};
}

/** Match the browser registry's order before omitting pages that require their own component. */
function declaredSettingsPages({ plugins }: FeaturePluginSelection) {
  const pages = [];
  for (const { enabled, release } of plugins) {
    if (!enabled) continue;
    const { pluginId, contributions } = release;
    for (const page of contributions) {
      if (page.kind !== "settings.page") continue;
      const id = uiContributionId(pluginId, page.localId);
      pages.push({ id, pluginId, page, after: new Set(page.after) });
    }
  }
  pages.sort((a, b) => a.page.order - b.page.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const pending = new Map(pages.map((entry) => [entry.id, entry]));
  for (const { id, page } of pages) {
    for (const next of page.before ?? []) pending.get(next)?.after.add(id);
  }
  const byPlugin = new Map<string, PluginSettingsPageFields[]>();
  while (pending.size > 0) {
    // A cycle in browser ordering must not prevent the host from starting.
    const { id, pluginId, page } =
      pending.values().find(({ after }) => after.isDisjointFrom(pending)) ??
      pending.values().next().value!;
    pending.delete(id);
    if (!page.fields?.length) continue;
    const settingsPages = byPlugin.get(pluginId) ?? [];
    settingsPages.push({
      id,
      title: page.title,
      ...(page.searchTerms && { searchTerms: page.searchTerms }),
      fields: page.fields,
    });
    byPlugin.set(pluginId, settingsPages);
  }
  return byPlugin;
}

type StartPhase = NonNullable<ServerFeaturePlugin["startup"]>["phase"];

interface PluginStart {
  readonly release: FeaturePluginRelease;
  /** `waiting` has loaded code and needs its services before it can activate. */
  status: "starting" | "waiting" | "active" | "failed" | "changed";
  phase: StartPhase;
  startedAt: number;
  /**
   * Its import began and has not succeeded. It cannot be cancelled, and the module cache keeps a
   * failed one, so only a restart can load the code again.
   */
  needsRestart?: boolean;
  /** Written by the host for the operator, unlike the plugin's own error. */
  problem?: string | undefined;
  definition?: {
    readonly plugin: ReturnType<typeof validateServerFeaturePluginIdentity>;
    readonly resources: FeatureTaskResources.BoundTaskResources | undefined;
  };
}

const make = Effect.fn("FeatureRuntime.make")(function* (
  input: unknown,
  remoteLoader: FeatureRemoteLoader,
  providerPlugins: ReadonlyArray<FeaturePluginIdentity>,
) {
  const selected = yield* Effect.try({
    try: () => decodeFeaturePluginSelection(input),
    catch: (cause) => new FeaturePluginSelectionError({ cause }),
  });
  const stateStore = yield* FeatureStateStore.FeatureStateStore;
  const evaluationPlugin = yield* Effect.serviceOption(EvaluationPlugin);
  const agentCommands = yield* Effect.serviceOption(AgentCommands.AgentCommands);
  const contexts = yield* Effect.serviceOption(ContextRegistry);
  const domains = yield* Effect.serviceOption(DomainRegistry);
  const domainStore = yield* Effect.serviceOption(DomainStore);
  const finalizations = yield* Effect.serviceOption(FinalizationContributions);
  const evidence = yield* Effect.serviceOption(FeatureEvidenceHost);
  const repositories = yield* Effect.serviceOption(ProjectRepositories.FeatureProjectRepositories);
  const storage = yield* Effect.serviceOption(FeatureProjectStorageStore);
  const previews = Option.getOrUndefined(
    yield* Effect.serviceOption(FeaturePreviews.FeaturePreviews),
  );
  const projectWorkers = yield* Effect.serviceOption(ProjectWorkers.FeatureProjectWorkers);
  const contextDelivery = yield* Effect.serviceOption(ContextDeliveryStore);
  const domainCommit = yield* Effect.serviceOption(DomainCommit);
  const tasks = yield* Effect.serviceOption(TaskRegistry);
  const resourceRoots = yield* FeatureResourceRoots;
  const taskResources = Option.getOrUndefined(
    yield* Effect.serviceOption(FeatureTaskResources.FeatureTaskResources),
  );
  const codeUnavailable = yield* CodeUnavailableFeatures;
  const findCompanion = yield* FeatureCompanions;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const unavailableCapability = (release: FeaturePluginRelease) => {
    if (!isHostedFeatureRelease(release)) return "Unsupported feature manifest or contribution.";
    if (release.projectStorage && Option.isNone(storage)) return "Project storage is unavailable.";
    if (release.previews && previews === undefined) return "Feature previews are unavailable.";
    if (release.agentCommands && Option.isNone(agentCommands))
      return "Agent commands are unavailable.";
    if (release.contexts && (Option.isNone(contexts) || Option.isNone(contextDelivery)))
      return "Context delivery is unavailable.";
    if (
      release.domains &&
      (Option.isNone(domains) || Option.isNone(domainCommit) || Option.isNone(tasks))
    )
      return "Feature domains are unavailable.";
    if (release.finalizations && Option.isNone(finalizations))
      return "Feature finalization is unavailable.";
    if (release.subscriptions && Option.isNone(domainStore))
      return "Feature subscriptions are unavailable.";
    if (
      (release.evidence || release.projectWorkers?.some((worker) => worker.evidence)) &&
      Option.isNone(evidence)
    )
      return "Feature evidence is unavailable.";
    if (release.resources && (!taskResources || !resourceRoots.has(release.pluginId)))
      return "Verified task resources are unavailable.";
    if (release.evidence?.projectFolder && Option.isNone(repositories))
      return "Project folders are unavailable.";
    if (release.projectWorkers) {
      if (Option.isNone(projectWorkers)) return "Project workers are unavailable.";
      for (const worker of release.projectWorkers) {
        const resources = worker.resources ?? [];
        if (resources.length && !resourceRoots.has(release.pluginId))
          return "Verified project worker resources are unavailable.";
        const selected = resources.filter(
          ({ platforms, architectures }) =>
            platforms.some((target) => target === platform) &&
            architectures.some((target) => target === architecture),
        );
        if (
          new Set(selected.map(({ localId }) => localId)).size !==
            new Set(resources.map(({ localId }) => localId)).size ||
          (platform === "win32" && selected.some(({ kind }) => kind === "native-worker"))
        )
          return "Project worker resources are unsupported on this host.";
      }
    }
  };
  const refusals = new Map(
    selected.plugins.flatMap(({ release }) => {
      const reason = unavailableCapability(release);
      return reason ? [[release.pluginId, reason] as const] : [];
    }),
  );
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  if (Option.isSome(domains)) {
    yield* domains.value.claimSelection.pipe(
      Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })),
    );
  }
  // A manifest can be inspectable without being eligible to block a turn or
  // enqueue work. Reconcile even when the last plugin was removed.
  const admitted = {
    ...selected,
    plugins: selected.plugins.filter(({ release }) => !refusals.has(release.pluginId)),
  };
  if (Option.isSome(contexts)) yield* contexts.value.configure(admitted);
  const threadPolicies = yield* Effect.serviceOption(ThreadPolicyRegistry);
  const routing = yield* Effect.serviceOption(ThreadPolicyRouting.ThreadPolicyRouting);
  const continuations = yield* Effect.serviceOption(
    ThreadPolicyContinuationStore.ThreadPolicyContinuationStore,
  );
  if (Option.isSome(threadPolicies)) {
    yield* threadPolicies.value
      .configure(admitted)
      .pipe(Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })));
  }
  if (Option.isSome(finalizations)) {
    yield* finalizations.value
      .reconcile({
        ...admitted,
        plugins: admitted.plugins.map((plugin) =>
          codeUnavailable.has(plugin.release.pluginId) ? { ...plugin, enabled: true } : plugin,
        ),
      })
      .pipe(Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })));
  }
  const random = yield* SecureRandom.SecureRandom;
  const parentScope = yield* Effect.scope;
  const activations = new Map<string, Activation & ServiceProvider>();
  const catalog = yield* SubscriptionRef.make<ReadonlyArray<ServerFeaturePlugin>>([]);
  const entries = new Map<string, ServerFeaturePlugin>();
  const selectionIsCurrent = yield* FeatureSelectionCheck;
  const tools: FeatureToolBinding[] = [];
  const providerIdentities = providerPlugins.map(({ pluginId, releaseId, hostApiVersion }) =>
    Object.freeze({ pluginId, releaseId, hostApiVersion }),
  );
  let closed = false;
  // Admitted services, tasks and workers become callable together, once every activation and
  // the context and thread-policy registries are final. Closing also wakes waiting callers.
  let publicationStarted = false;
  let published = false;
  const publication = yield* Deferred.make<void>();
  const activationScope = yield* Scope.fork(parentScope, "sequential");
  const commandInstallations = new Set<AgentCommands.StagedCommands>();
  const running = new Set<Fiber.Fiber<unknown, unknown>>();
  let abandoned = false;
  // A plugin can ignore interruption, so its attempt is stopped without waiting for it forever.
  const stopStarts = Effect.suspend(() => {
    if (running.size === 0) return Effect.void;
    return Fiber.interruptAll([...running]).pipe(
      Effect.forkDetach({ startImmediately: true }),
      Effect.flatMap(Fiber.join),
      Effect.timeoutOption(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS),
      Effect.asVoid,
    );
  });
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      closed = true;
      // Withdraw PATH entries before a stalled worker or a later plugin's finalizer can delay us.
      return Effect.forEach([...commandInstallations], (commands) => commands.retire, {
        discard: true,
        concurrency: "unbounded",
      }).pipe(
        Effect.andThen(Deferred.succeed(publication, undefined)),
        Effect.andThen(published || abandoned ? stopStarts : Effect.void),
      );
    }),
  );

  const conflicts = (release: FeaturePluginRelease) =>
    providerIdentities.some(
      (provider) =>
        provider.pluginId === release.pluginId &&
        (provider.releaseId !== release.releaseId ||
          provider.hostApiVersion !== release.hostApiVersion),
    );
  const pagesByPlugin = declaredSettingsPages(admitted);
  const advertise = (release: FeaturePluginRelease) => ({
    pluginId: release.pluginId,
    ...featureTitle(release),
    ...(release.evidence?.projectFolder && { projectFolder: true as const }),
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    ...(release.threadKinds && {
      threadKinds: Object.freeze(release.threadKinds.map(copyThreadKindDeclaration)),
    }),
    ...(release.modelRoles && { modelRoles: release.modelRoles }),
    ...(release.skillPack && { skillPack: release.skillPack }),
    ...(release.nativeInput && { nativeInput: true as const }),
    operations: Object.freeze(
      release.operations.map((operation) => Object.freeze({ ...operation })),
    ),
    ...(release.domains?.some((domain) =>
      domain.tasks.some((task) => task.resourceClass === "generation"),
    ) && { usesModels: true }),
  });
  const list = Effect.fnUntraced(function* (entry: ServerFeaturePlugin) {
    entries.set(entry.pluginId, Object.freeze(entry));
    if (published) yield* publishCatalog;
  });
  // The catalog stays in the user's selection order.
  const publishCatalog = Effect.suspend(() =>
    SubscriptionRef.set(
      catalog,
      Object.freeze(
        selected.plugins.flatMap(({ release }) => {
          const entry = entries.get(release.pluginId);
          return entry ? [entry] : [];
        }),
      ),
    ),
  );
  const listUnavailable = (
    { release, phase }: PluginStart,
    status: NonNullable<ServerFeaturePlugin["startup"]>["status"],
    canRetry = false,
  ) =>
    list({
      ...advertise(release),
      available: false,
      startup: Object.freeze({ status, phase, canRetry }),
    });

  const starts = new Map<string, PluginStart>();
  const notifications = new Map<string, Effect.Effect<void>>();

  /** The CLI can change the selection from another process, so this has to ask. */
  const withdrawRetryOnceChanged = Effect.fnUntraced(function* (start: PluginStart) {
    const { startedAt } = start;
    const offered = () => !closed && start.status === "failed" && start.startedAt === startedAt;
    while (offered()) {
      yield* Effect.sleep(RETRY_SELECTION_POLL_MS);
      if ((yield* selectionIsCurrent(start.release.pluginId)) || !offered()) continue;
      start.status = "changed";
      yield* listUnavailable(start, "changed");
    }
  });

  const offerRetry = (start: PluginStart) =>
    start.status === "failed" && !start.needsRestart && !closed
      ? listUnavailable(start, "failed", true).pipe(
          Effect.andThen(Effect.forkIn(withdrawRetryOnceChanged(start), parentScope)),
        )
      : Effect.void;

  /**
   * Runs one phase of a plugin's only attempt. It succeeds once the phase settles, and the host
   * may stop waiting for it earlier. The phase itself is stopped at the start limit.
   */
  const runPhase = Effect.fnUntraced(function* <A, E, R, R2>(
    start: PluginStart,
    phase: StartPhase,
    work: Effect.Effect<A, E, R>,
    onSuccess: (value: A) => Effect.Effect<void, never, R2>,
    release: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void> = () => Effect.void,
  ) {
    const { pluginId } = start.release;
    start.status = "starting";
    start.phase = phase;
    yield* listUnavailable(start, "starting");
    const startedAt = yield* Clock.currentTimeMillis;
    const settle = Effect.gen(function* () {
      const worker = yield* Effect.forkDetach(work, { startImmediately: true });
      running.add(worker);
      worker.addObserver(() => running.delete(worker));
      const settled = yield* Fiber.await(worker).pipe(
        Effect.timeoutOption(FEATURE_PLUGIN_START_LIMIT_MS),
      );
      const exit: Exit.Exit<A, E | Cause.TimeoutError> = Option.getOrElse(settled, () =>
        Exit.fail(new Cause.TimeoutError()),
      );
      const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
      // A change after this read is missed, exactly like one made after the plugin was published.
      // Either way it needs the restart that applies every selection change.
      const changed = !closed && !(yield* selectionIsCurrent(pluginId));
      if (Exit.isSuccess(exit) && !changed && !closed) return yield* onSuccess(exit.value);
      start.status = changed ? "changed" : "failed";
      yield* listUnavailable(start, start.status);
      if (!closed) {
        yield* changed
          ? Effect.logInfo("Feature plugin changed while it was starting", {
              pluginId,
              phase,
              durationMs,
            })
          : Effect.logWarning("Feature plugin is unavailable", {
              pluginId,
              phase,
              reason: Exit.isFailure(exit) ? unavailableReason(exit.cause) : "activation-failed",
              ...(start.problem && { problem: start.problem }),
              durationMs,
            });
      }
      // Finalizers run uninterruptibly, so a wedged plugin cleanup is detached rather than awaited.
      // Until it ends, the plugin still holds what it registered and cannot start again.
      const cleanup = yield* Fiber.interrupt(worker).pipe(
        Effect.andThen(release(exit)),
        Effect.exit,
        Effect.tap(() => offerRetry(start)),
        Effect.forkDetach({ startImmediately: true }),
      );
      const cleanupExit = yield* Fiber.join(cleanup).pipe(
        Effect.timeoutOption(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS),
      );
      if (Option.isNone(cleanupExit)) {
        yield* Effect.logWarning("Feature activation cleanup timed out", { pluginId });
      } else if (Exit.isFailure(cleanupExit.value)) {
        yield* Effect.logWarning("Feature activation cleanup failed", { pluginId });
      }
    });
    return yield* Effect.forkDetach(settle, { startImmediately: true });
  });

  /** The host's own start waits this long for a phase, then leaves it running. */
  const waitForPhase = Effect.fnUntraced(function* (
    start: PluginStart,
    phase: Fiber.Fiber<void, never>,
  ) {
    const settled = yield* Fiber.await(phase).pipe(
      Effect.timeoutOption(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          abandoned = true;
        }),
      ),
    );
    if (Option.isNone(settled) && start.status === "starting" && !closed)
      yield* Effect.logWarning("Feature plugin is still starting", {
        pluginId: start.release.pluginId,
        phase: start.phase,
        elapsedMs: FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
      });
  });

  const loadDefinition = Effect.fnUntraced(function* (start: PluginStart) {
    const { release } = start;
    yield* Effect.try({
      try: () => {
        validateFeatureReleaseCompatibility(release, {
          hostApiVersion: FEATURE_PLUGIN_API_VERSION,
          effectVersion: effectPackageJson.version,
        });
        validateNodePluginArtifact(release.artifacts.node);
      },
      catch: (cause) => new FeatureActivationError({ cause }),
    });
    if (release.state !== undefined) {
      yield* stateStore.reserve({ format: 1, plugins: [{ enabled: true, release }] });
      const retained = yield* stateStore.inspect(release.state.namespace);
      if (retained !== null && release.state.schemaVersion < retained.minimumReaderVersion) {
        return yield* new FeatureActivationError({
          cause: "The selected release cannot read the stored feature state.",
        });
      }
    }
    const resources = release.resources
      ? yield* taskResources!
          .bind(release, release.resources, resourceRoots.get(release.pluginId)!)
          .pipe(Effect.mapError((cause) => new FeatureActivationError({ cause })))
      : undefined;
    if (closed) return yield* new FeatureActivationError({ cause: "Feature host closed." });
    start.needsRestart = true;
    const plugin = yield* Effect.tryPromise({
      try: async () => validateServerFeaturePluginIdentity(await remoteLoader(release), release),
      catch: (cause) => new FeatureActivationError({ cause }),
    });
    start.needsRestart = false;
    return { plugin, resources };
  });
  const load = (start: PluginStart) =>
    runPhase(start, "load", loadDefinition(start), (definition) => {
      start.definition = definition;
      start.status = "waiting";
      return published ? startWaiting : Effect.void;
    });
  for (const { enabled, release } of admitted.plugins) {
    if (!enabled || conflicts(release) || closed) continue;
    const start: PluginStart = {
      release,
      status: "starting",
      phase: "load",
      startedAt: yield* Clock.currentTimeMillis,
    };
    starts.set(release.pluginId, start);
    yield* waitForPhase(start, yield* load(start));
  }
  // Plan only from definitions that loaded and match their release. A provider that cannot
  // load is not a candidate, so it neither satisfies nor makes a dependency ambiguous.
  const planStarts = () =>
    planFeatureDependencies(
      admitted.plugins.map(({ release }) => release),
      new Set([...starts].flatMap(([id, { definition }]) => (definition ? [id] : []))),
    );
  type Plan = ReturnType<typeof planStarts>;
  /** The plugin's service bindings, or undefined while a required provider is not active. */
  const readyServices = (plan: Plan, pluginId: string) => {
    const planned = plan.plugins.find((entry) => entry.pluginId === pluginId);
    return !planned ||
      planned.unavailable ||
      planned.services.some(
        ({ required, provider }) => required && (!provider || !activations.has(provider.pluginId)),
      )
      ? undefined
      : planned.services;
  };
  const plan = planStarts();
  const positions = new Map(plan.order.map((id, index) => [id, index]));
  // Start providers before consumers.
  const ordered = plan.plugins.some((plugin) => plugin.services.length > 0)
    ? selected.plugins.toSorted(
        (left, right) =>
          (positions.get(left.release.pluginId) ?? plan.order.length) -
          (positions.get(right.release.pluginId) ?? plan.order.length),
      )
    : selected.plugins;
  /** Undoes a start before anything could use it. Its registrations end with its scope. */
  const takeBack = Effect.fnUntraced(function* (
    start: PluginStart,
    status: "waiting" | "changed" | "failed",
    activation: Activation | undefined = activations.get(start.release.pluginId),
  ) {
    const { pluginId } = start.release;
    activations.delete(pluginId);
    notifications.delete(pluginId);
    tools.splice(0, tools.length, ...tools.filter((tool) => tool.pluginId !== pluginId));
    start.status = status;
    if (activation?.commands) {
      yield* activation.commands.retire;
      commandInstallations.delete(activation.commands);
    }
    yield* listUnavailable(start, status);
    yield* Effect.logInfo("Feature plugin was taken back before it was published", {
      pluginId,
      reason:
        status === "failed"
          ? "command-publication-failed"
          : status === "changed"
            ? "selection-changed"
            : "provider-unavailable",
    });
    if (!activation) return;
    const cleanup = yield* Scope.close(activation.scope, Exit.void).pipe(
      Effect.exit,
      Effect.tap(() => (status === "failed" ? offerRetry(start) : Effect.void)),
      Effect.forkDetach({ startImmediately: true }),
    );
    const settled = yield* Fiber.await(cleanup).pipe(
      Effect.timeoutOption(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS),
    );
    if (Option.isNone(settled))
      yield* Effect.logWarning("Feature activation cleanup timed out", { pluginId });
  });
  const publishCommands = Effect.fnUntraced(function* (start: PluginStart, activation: Activation) {
    if (!activation.commands) return true;
    if (closed) return false;
    commandInstallations.add(activation.commands);
    const result = yield* Effect.exit(activation.commands.publish);
    if (Exit.isSuccess(result)) return true;
    yield* takeBack(start, "failed", activation);
    return false;
  });
  const activate = Effect.fnUntraced(function* (
    start: PluginStart,
    { plugin, resources }: NonNullable<PluginStart["definition"]>,
    services: NonNullable<ReturnType<typeof readyServices>>,
  ) {
    const { release } = start;
    const scope = yield* Scope.fork(activationScope, "sequential");
    const isCurrent = () =>
      !closed &&
      scope.state._tag !== "Closed" &&
      activations.get(release.pluginId)?.scope === scope;
    const bindings = bindFeatureServices({
      pluginId: release.pluginId,
      environmentId,
      bindings: services,
      // An optional provider can load after this plugin started without it.
      lateProvider: (localId) =>
        planStarts()
          .plugins.find(({ pluginId }) => pluginId === release.pluginId)
          ?.services.find((service) => service.localId === localId)?.provider,
      activations,
      isCurrent,
      published: Deferred.await(publication),
    });
    const ready = yield* Deferred.make<void>();
    const candidate = Effect.gen(function* () {
      const projectStorage =
        plugin.projectStorage && Option.isSome(storage)
          ? storage.value.bind({
              pluginId: release.pluginId,
              environmentId,
              collections: plugin.projectStorage,
              isCurrent,
            })
          : unavailableProjectStorage;
      const workspaceAccess =
        release.evidence?.projectFolder && Option.isSome(repositories)
          ? repositories.value.workspaceAccess
          : undefined;
      if (release.evidence && Option.isSome(evidence)) evidence.value.prepare();
      const bindEvidence = makeEvidenceBinding(
        release,
        Option.getOrUndefined(evidence),
        isCurrent,
        workspaceAccess,
      );
      const bindProjectEvidence = makeProjectEvidenceBinding(
        release,
        Option.getOrUndefined(evidence),
        isCurrent,
        workspaceAccess,
      );
      if (closed) return yield* new FeatureActivationError({ cause: "Feature host closed." });
      const state =
        plugin.state === undefined
          ? {
              get snapshot(): FeatureStateSnapshot {
                throw new Error("A stateless feature has no state capability.");
              },
            }
          : { snapshot: yield* stateStore.prepare(release, plugin.state) };
      if (closed) return yield* new FeatureActivationError({ cause: "Feature host closed." });
      let queryWorker: ProjectWorkers.QueryProjectWorker | undefined;
      if (plugin.projectWorkers !== undefined) {
        if (Option.isNone(projectWorkers))
          return yield* new FeatureActivationError({ cause: "Project workers are unavailable." });
        queryWorker = yield* projectWorkers.value
          .register({
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            workers: plugin.projectWorkers,
            projectFolder: release.evidence?.projectFolder === true,
            checkoutExclusions: release.evidence?.checkoutExclusions === true,
            latestCompaction: release.evidence?.latestCompaction === true,
            resourceRoot: resourceRoots.get(release.pluginId),
            state,
            projectStorage,
            services: bindings,
            awaitReady: Deferred.await(ready).pipe(Effect.andThen(Deferred.await(publication))),
            ...(Option.isSome(evidence) ? { evidence: evidence.value } : {}),
            isCurrent,
          })
          .pipe(
            Scope.provide(scope),
            Effect.mapError((cause) => new FeatureActivationError({ cause })),
          );
      }
      const companion = yield* findCompanion(release.pluginId);
      start.problem = companion.problem;
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A remote failure is unknown until the host wraps it at this boundary.
      const handlers = yield* plugin.activate.pipe(
        Effect.provideService(FeatureState, state),
        Effect.provideService(FeatureProjectStorage, projectStorage.reader),
        Effect.provideService(FeatureServices, bindings),
        Effect.provideService(FeatureCompanion, companion.files),
        Scope.provide(scope),
        Effect.updateContext<never, never>(hostTracingContext),
        Effect.mapError((cause) => new FeatureActivationError({ cause })),
        Effect.tapError(({ cause }) =>
          Effect.sync(() => {
            if (isResourceError(cause) && cause.code === "integrity")
              start.problem ??= companion.repair;
          }),
        ),
      );
      start.problem = undefined;
      const operations = yield* Effect.try({
        try: () => compileFeatureOperations(handlers, release),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      const generation = yield* random.uuidV4();
      for (const implementation of plugin.previews ?? []) {
        yield* previews!
          .register({
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            generation,
            implementation,
            isCurrent,
            nativeInputPreview: release.nativeInput?.preview,
          })
          .pipe(
            Scope.provide(scope),
            Effect.mapError((cause) => new FeatureActivationError({ cause })),
          );
      }
      const bindingsForTools = yield* Effect.try({
        try: () =>
          compileFeatureTools(release, generation, operations, plugin.domains, isCurrent, tools),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      const provider = yield* acquireFeatureServices({
        plugin,
        scope,
        state,
        bindings,
        projectStorage,
      });
      if (
        release.threadKinds?.some((kind) => kind.routing.type === "plugin") &&
        Option.isNone(routing)
      ) {
        return yield* new FeatureActivationError({
          cause: "Feature thread routing is unavailable.",
        });
      }
      if (release.threadKinds?.some((kind) => kind.continuation.type === "plugin")) {
        if (Option.isNone(continuations)) {
          return yield* new FeatureActivationError({
            cause: "Feature thread continuation is unavailable.",
          });
        }
        yield* continuations.value
          .install(release, () => !closed && scope.state._tag !== "Closed")
          .pipe(Effect.mapError((cause) => new FeatureActivationError({ cause })));
      }
      if (!(yield* selectionIsCurrent(release.pluginId)))
        return yield* new FeatureActivationError({ cause: "The saved selection changed." });
      const contributions = yield* registerFeatureContributions({
        ...(resources && { resources }),
        release,
        plugin,
        generation,
        projectStorage,
        queryWorker,
        ...(workspaceAccess && { workspaceAccess }),
        bindEvidence,
        bindProjectEvidence,
        services: bindings,
        isCurrent,
        isPublished: () => published,
        isOpen: () => !closed && scope.state._tag !== "Closed",
      }).pipe(Scope.provide(scope));
      const commands =
        plugin.agentCommands && Option.isSome(agentCommands)
          ? yield* agentCommands.value
              .stage({ commands: plugin.agentCommands, isActive: () => published && isCurrent() })
              .pipe(
                Scope.provide(scope),
                Effect.mapError((cause) => new FeatureActivationError({ cause })),
              )
          : undefined;
      const [firstCollection, ...otherCollections] = release.projectStorage ?? [];
      return {
        releaseId: release.releaseId,
        generation,
        scope,
        nativeInput: release.nativeInput,
        commands,
        operations,
        ...(plugin.historySearch && { historySearch: plugin.historySearch }),
        hostResources: release.hostResources !== undefined,
        bindingsForTools,
        openIssues: release.evidence?.version === "3" && release.evidence.openIssues === true,
        openPullRequests:
          release.evidence?.version === "3" && release.evidence.openPullRequests === true,
        projectWorktrees:
          release.evidence?.version === "3" && release.evidence.projectWorktrees === true,
        projectFolder: release.evidence?.version === "3" && release.evidence.projectFolder === true,
        hasGenerationTasks: advertise(release).usesModels === true,
        queryWorker,
        projectStorage,
        ...(release.projectStorageWatch &&
          firstCollection !== undefined && {
            watchedCollections: Object.freeze([
              firstCollection.localId,
              ...otherCollections.map(({ localId }) => localId),
            ] as const),
          }),
        subscriptions: new Map(release.subscriptions?.map((entry) => [entry.localId, entry])),
        ...provider,
        ...contributions,
        ...(bindEvidence && { bindEvidence }),
        ...(bindProjectEvidence && { bindProjectEvidence }),
      };
    });
    const publish = Effect.fnUntraced(function* (activation: Effect.Success<typeof candidate>) {
      const executionWorkers = release.projectWorkers?.filter(
        ({ evidence }) => evidence?.version === "2",
      );
      if (publicationStarted) yield* Deferred.await(publication);
      if (closed) return;
      // Its required provider can be taken back while it activates.
      if (!readyServices(planStarts(), release.pluginId))
        return yield* takeBack(start, "waiting", activation);
      if (published && activation.commands) {
        if (!(yield* publishCommands(start, activation)) || closed) return;
      }
      activations.set(release.pluginId, activation);
      tools.push(...activation.bindingsForTools);
      start.status = "active";
      if (
        plugin.modelEvaluation &&
        release.pluginId === "t3/model-evaluations" &&
        Option.isSome(evaluationPlugin)
      ) {
        evaluationPlugin.value.bind(() =>
          published && isCurrent() ? plugin.modelEvaluation : undefined,
        );
      }
      yield* Deferred.succeed(ready, undefined);
      const navigationPageSearchTerms: Record<string, readonly string[]> = {};
      let pageCount = 0;
      for (const page of release.contributions) {
        if (
          page.kind !== "navigation.page" ||
          !("searchTerms" in page) ||
          !page.searchTerms?.length
        )
          continue;
        if (pageCount === PLUGIN_NAVIGATION_SEARCH_PAGE_LIMIT) {
          yield* Effect.logWarning("Feature exceeds the navigation search page limit", {
            pluginId: release.pluginId,
          });
          break;
        }
        navigationPageSearchTerms[`${release.pluginId}/${page.localId}`] = Object.freeze([
          ...page.searchTerms,
        ]);
        pageCount++;
      }
      const settingsPages = pagesByPlugin.get(release.pluginId);
      const webInventory = release.screens?.length
        ? /^\/federation\/installed\/([a-f0-9]{64})\/web\/mf-manifest\.json$/.exec(
            release.artifacts.web?.entry ?? "",
          )?.[1]
        : undefined;
      yield* list({
        ...advertise(release),
        available: true,
        generation: activation.generation,
        ...(settingsPages && { settingsPages }),
        ...(release.screens && { screens: release.screens }),
        ...(webInventory && { webInventory }),
        ...(pageCount > 0 && {
          navigationPageSearchTerms: Object.freeze(navigationPageSearchTerms),
        }),
        ...(activation.domains && { domains: activation.domains }),
        ...(activation.watchedCollections && {
          projectStorageWatch: activation.watchedCollections,
        }),
        ...(release.subscriptions && {
          subscriptions: Object.freeze(
            release.subscriptions.map((subscription) => Object.freeze({ ...subscription })),
          ),
        }),
        ...(executionWorkers?.length && {
          projectExecutionEvidence: Object.freeze({
            includeArchived: executionWorkers.some((worker) => worker.includeArchived === true),
          }),
        }),
      });
      if (!published) {
        notifications.set(release.pluginId, activation.notify);
        return;
      }
      yield* activation.notify;
      if (Option.isSome(continuations)) yield* continuations.value.notifyAvailable;
      yield* Effect.logInfo("Feature plugin became available after startup", {
        pluginId: release.pluginId,
        durationMs: (yield* Clock.currentTimeMillis) - start.startedAt,
      });
      yield* startWaiting;
    });
    return yield* runPhase(start, "activate", candidate, publish, (exit) =>
      Scope.close(scope, exit),
    );
  });
  /** Starts every loaded plugin whose services became available after the host published. */
  const startWaiting: Effect.Effect<void> = Effect.suspend(() => {
    const plan = planStarts();
    return Effect.forEach(
      [...starts.values()],
      (start) => {
        if (closed || start.status !== "waiting" || !start.definition) return Effect.void;
        const services = readyServices(plan, start.release.pluginId);
        if (!services) return listUnavailable(start, "waiting");
        // Claimed at once: two providers can settle together and both come here.
        start.status = "starting";
        return activate(start, start.definition, services).pipe(Effect.asVoid);
      },
      { discard: true },
    );
  }).pipe(
    Effect.provideContext(yield* Effect.context<Effect.Services<ReturnType<typeof activate>>>()),
  );
  for (const { enabled, release } of ordered) {
    const { pluginId } = release;
    const refusal = refusals.get(pluginId);
    if (refusal) {
      const {
        threadKinds: _threadKinds,
        usesModels: _usesModels,
        ...identity
      } = advertise(release);
      yield* list({ ...identity, operations: Object.freeze([]), available: false });
      if (enabled) {
        yield* Effect.logWarning("Feature plugin cannot activate on this host", {
          reason: refusal,
          pluginId,
          format: release.format,
        });
      }
      continue;
    }
    const start = starts.get(pluginId);
    if (!start) {
      yield* list({ ...advertise(release), available: false });
      if (enabled && conflicts(release)) {
        yield* Effect.logWarning("Feature release conflicts with its provider selection", {
          pluginId,
        });
      }
      continue;
    }
    if (start.status !== "waiting" || !start.definition) continue;
    const services = readyServices(plan, pluginId);
    if (!services) {
      yield* listUnavailable(start, "waiting");
      yield* Effect.logWarning("Feature service dependency unavailable", { pluginId });
      continue;
    }
    yield* waitForPhase(start, yield* activate(start, start.definition, services));
  }

  let queryHistory: HistoryQueryRunner | undefined;
  const dispatch = yield* makeFeatureDispatch(activations, () => closed, tools, {
    history: () => queryHistory,
    issues: Option.getOrUndefined(yield* Effect.serviceOption(IssueService)),
    pullRequests: Option.getOrUndefined(yield* Effect.serviceOption(PullRequestService)),
    providers: Option.getOrUndefined(yield* Effect.serviceOption(FeatureProviders)),
    previews,
  });
  // Nothing is callable yet, so a plugin that started before the user changed it is taken back
  // here. Each round reads every entry again, because taking one back can take a while.
  for (let settled = false; !settled && !closed;) {
    settled = true;
    for (const start of starts.values()) {
      if (start.status !== "active") continue;
      const current = yield* selectionIsCurrent(start.release.pluginId);
      // A consumer goes back to waiting when its required provider was taken back.
      if (current && readyServices(planStarts(), start.release.pluginId)) continue;
      settled = false;
      yield* takeBack(start, current ? "waiting" : "changed");
    }
  }
  if (Option.isSome(contexts)) yield* contexts.value.finish;
  if (Option.isSome(threadPolicies)) yield* threadPolicies.value.finish;
  // Freeze the startup group. Keep its tasks private until failed command renames
  // have withdrawn both the provider and its dependent activations.
  publicationStarted = true;
  let failedProvider = false;
  for (const [pluginId, activation] of activations) {
    if (closed) break;
    const start = starts.get(pluginId);
    if (!start) continue;
    if (failedProvider && !readyServices(planStarts(), pluginId)) {
      yield* takeBack(start, "waiting");
      continue;
    }
    if (activation.commands && !(yield* publishCommands(start, activation))) failedProvider = true;
  }
  published = !closed;
  const dataTools = yield* Effect.serviceOption(PluginDataTools.PluginDataTools);
  if (published && Option.isSome(dataTools)) yield* dataTools.value.publish(tools);
  yield* publishCatalog;
  yield* Deferred.succeed(publication, undefined);
  if (closed) yield* stopStarts;
  for (const notify of notifications.values()) yield* notify;
  if (Option.isSome(continuations)) yield* continuations.value.notifyAvailable;
  // A provider that settled after its consumers were passed over releases them here.
  yield* startWaiting;
  /** A waiting plugin still starts when its services are ready or another plugin may provide them. */
  const isStarting = (pluginId: string) => {
    const status = starts.get(pluginId)?.status;
    return (
      status === "starting" ||
      (status === "waiting" &&
        (readyServices(planStarts(), pluginId) !== undefined ||
          [...starts.values()].some((start) => start.status === "starting")))
    );
  };
  const distributionDefault = selected.defaultThreadPolicySelection?.kind;
  const distributionThreadPolicyDefaultAvailable = Effect.gen(function* () {
    if (distributionDefault === undefined || Option.isNone(threadPolicies)) return false;
    if (yield* Effect.isSuccess(threadPolicies.value.resolveDistributionDefault)) return true;
    return isStarting(distributionDefault.pluginId) ? undefined : false;
  });
  const claimRetry = Effect.fnUntraced(function* (
    pluginId: string,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const start = starts.get(pluginId);
    if (closed || !start) return "unavailable" as const;
    if (start.status === "changed") return "changed" as const;
    if (start.status !== "failed") return "started" as const;
    if (!entries.get(pluginId)?.startup?.canRetry) return "unavailable" as const;
    // Claimed before the first wait, so two requests cannot both start it.
    start.status = "starting";
    start.startedAt = yield* Clock.currentTimeMillis;
    const current = yield* restore(selectionIsCurrent(pluginId)).pipe(
      Effect.onInterrupt(() =>
        Effect.suspend(() => {
          start.status = "failed";
          return offerRetry(start);
        }),
      ),
    );
    if (closed) return "unavailable" as const;
    if (!current) {
      start.status = "changed";
      yield* listUnavailable(start, "changed");
      return "changed" as const;
    }
    if (start.definition) {
      start.status = "waiting";
      yield* startWaiting;
    } else yield* load(start);
    return "started" as const;
  });
  const retry: FeatureRuntime["Service"]["retry"] = Effect.fn("FeatureRuntime.retry")(
    (pluginId) =>
      // A caller that goes away (a closed connection) must not strand the claimed plugin in
      // "starting" with no attempt running, so only the selection read can be interrupted.
      Effect.uninterruptibleMask((restore) => claimRetry(pluginId, restore)),
    Effect.provideContext(yield* Effect.context<Effect.Services<ReturnType<typeof load>>>()),
  );
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const openSubscription = Effect.fn("FeatureRuntime.subscribe")(function* (
    input: PluginSubscriptionInput,
    principal: FeaturePrincipal,
  ) {
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const failure = (code: PluginSubscriptionError["code"]) =>
      new PluginSubscriptionError({ requestId, code, retryable: false });
    if (!principal.scopes.includes(AuthOrchestrationReadScope)) return yield* failure("forbidden");
    const request = yield* decodeSubscription(input).pipe(
      Effect.mapError(() => failure("invalid-input")),
    );
    const activation = activations.get(request.pluginId);
    if (closed || activation === undefined || Option.isNone(domains) || Option.isNone(domainStore))
      return yield* failure("unavailable");
    const declaration = activation.subscriptions?.get(request.subscriptionId);
    if (
      activation.releaseId !== request.releaseId ||
      activation.generation !== request.generation ||
      declaration === undefined ||
      declaration.version !== request.subscriptionVersion
    )
      return yield* failure("incompatible");
    const registration = domains.value.get(request.pluginId, declaration.domainId);
    if (registration === undefined || registration.generation !== activation.generation)
      return yield* failure("unavailable");
    // Admission and every delivery recheck scope: the journal can outlive its thread.
    const authorize = Effect.fnUntraced(function* () {
      if (!principal.scopes.includes(AuthOrchestrationReadScope))
        return yield* failure("forbidden");
      if (closed || !registration.isCurrent()) return yield* failure("unavailable");
      if (request.scope.environmentId !== environmentId) return yield* failure("invalid-scope");
      const project = yield* projects
        .get(request.scope.projectId)
        .pipe(Effect.mapError(() => failure("internal")));
      const thread = yield* threads
        .findThread(request.scope.threadId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (
        Option.isNone(project) ||
        thread === null ||
        thread.deletedAt !== null ||
        thread.projectId !== project.value.projectId
      )
        return yield* failure("invalid-scope");
    });
    yield* authorize();
    return subscribeFeatureDomain(domainStore.value, request, declaration, registration).pipe(
      Stream.mapEffect((frame) => authorize().pipe(Effect.as(frame))),
      // The activation scope closing ends every open feed, even one idling between commits.
      Stream.interruptWhen(Deferred.await(activation.closed)),
    );
  });
  const subscribe: FeatureRuntime["Service"]["subscribe"] = (input, principal) =>
    Stream.unwrap(openSubscription(input, principal)).pipe(
      Stream.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) return Stream.failCause(cause);
        const error = Cause.findErrorOption(cause);
        return Stream.fail(
          Option.isSome(error) && isSubscriptionError(error.value)
            ? error.value
            : new PluginSubscriptionError({
                requestId: isRequestId(input.requestId) ? input.requestId : "invalid-request",
                code: "internal",
                retryable: false,
              }),
        );
      }),
    );
  const decodeCollectionWatch = Schema.decodeUnknownEffect(PluginProjectCollectionWatchInput);
  const openCollectionWatch = Effect.fn("FeatureRuntime.watchProjectCollection")(function* (
    input: PluginProjectCollectionWatchInput,
    principal: FeaturePrincipal,
  ) {
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const failure = (code: PluginSubscriptionError["code"]) =>
      new PluginSubscriptionError({ requestId, code, retryable: false });
    if (!principal.scopes.includes(AuthOrchestrationReadScope)) return yield* failure("forbidden");
    const request = yield* decodeCollectionWatch(input).pipe(
      Effect.mapError(() => failure("invalid-input")),
    );
    const { scope, pluginId, collectionId } = request;
    const activation = activations.get(pluginId);
    if (closed || activation === undefined || activation.projectStorage === undefined)
      return yield* failure("unavailable");
    if (
      request.releaseId !== activation.releaseId ||
      request.generation !== activation.generation ||
      !activation.watchedCollections?.includes(collectionId)
    )
      return yield* failure("incompatible");
    const authorize = Effect.fn("FeatureRuntime.authorizeCollectionWatch")(function* () {
      if (!principal.scopes.includes(AuthOrchestrationReadScope))
        return yield* failure("forbidden");
      if (
        closed ||
        activation.scope.state._tag === "Closed" ||
        activations.get(pluginId) !== activation
      )
        return yield* failure("unavailable");
      if (scope.environmentId !== environmentId) return yield* failure("invalid-scope");
      const project = yield* projects
        .get(scope.projectId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (Option.isNone(project)) return yield* failure("invalid-scope");
      if (scope.threadId !== undefined) {
        const thread = yield* threads
          .findThread(scope.threadId)
          .pipe(Effect.mapError(() => failure("internal")));
        if (thread === null || thread.deletedAt !== null || thread.projectId !== scope.projectId)
          return yield* failure("invalid-scope");
      }
    });
    yield* authorize();
    return subscribeProjectCollection(activation.projectStorage, request, authorize).pipe(
      Stream.interruptWhen(Deferred.await(activation.closed)),
    );
  });
  const invokeEnvironmentService = Effect.fn("FeatureRuntime.invokeEnvironmentService")(function* <
    I,
    O,
    E,
  >(pluginId: string, localId: string, definition: FeatureServiceDefinition<I, O, E>, input: I) {
    const provider = activations.get(pluginId)?.services.get(localId);
    if (
      !provider ||
      definition.scope !== "environment" ||
      definition.target !== "node" ||
      featureServiceKey(provider.definition) !== featureServiceKey(definition)
    )
      return yield* new FeatureServiceError({ reason: "unavailable" });
    const consumer = "@host";
    const bindings = bindFeatureServices({
      pluginId: consumer,
      environmentId,
      activations,
      bindings: [
        {
          localId,
          token: definition,
          required: true,
          matches: [pluginId],
          cyclic: false,
          provider: { pluginId, localId },
        },
      ],
      isCurrent: () => published && !closed,
    });
    const binding = yield* resolveFeatureService(localId, definition).pipe(
      Effect.provideService(FeatureServices, bindings),
    );
    if (binding.status === "absent")
      return yield* new FeatureServiceError({ reason: "unavailable" });
    return yield* binding.invoke(input).pipe(
      Effect.provideService(FeatureServiceInvocation, {
        scope: { type: "environment", environmentId },
        principal: { runId: consumer },
        pluginId: consumer,
        consumerPluginId: consumer,
      }),
      Effect.scoped,
    );
  });
  return FeatureRuntime.of({
    ...dispatch,
    invokeEnvironmentService,
    environmentServiceProviders: (token) =>
      closed
        ? []
        : [...activations]
            .flatMap(([pluginId, { services }]) =>
              [...services].flatMap(([localId, { definition }]) =>
                featureServiceKey(definition) === featureServiceKey(token)
                  ? [{ pluginId, localId }]
                  : [],
              ),
            )
            .sort((left, right) => (left.pluginId < right.pluginId ? -1 : 1)),
    bindHistory: (query) => {
      queryHistory = query;
    },
    historySearch: () => {
      const active = activations.get("t3/external-history");
      return closed || active?.scope.state._tag === "Closed" ? undefined : active?.historySearch;
    },
    get catalog() {
      return SubscriptionRef.getUnsafe(catalog);
    },
    catalogChanges: SubscriptionRef.changes(catalog),
    retry,
    ...(distributionDefault && { distributionThreadPolicyDefault: distributionDefault }),
    distributionThreadPolicyDefaultAvailable,
    subscribe,
    watchProjectCollection: (input, principal) =>
      Stream.unwrap(openCollectionWatch(input, principal)),
    refusedFolders: Option.match(repositories, {
      onNone: () => noRefusedFolders,
      onSome: (service) => service.refusedFolders,
    }),
  });
});

function makeEvidenceBinding(
  release: FeaturePluginRelease,
  host: FeatureEvidenceHost["Service"] | undefined,
  admitted: () => boolean,
  workspaceAccess?: ProjectRepositories.WorkspaceAccess,
): Activation["bindEvidence"] {
  const version = release.evidence?.version;
  if (!version || !host) return undefined;
  return (scope, current, checkpointFiles) =>
    host.bind({
      scope,
      version,
      latestCompaction: release.evidence?.latestCompaction === true,
      checkpointFileVersions:
        checkpointFiles === true && release.evidence?.checkpointFileVersions === true,
      ...(workspaceAccess && { workspaceAccess }),
      isCurrent: Effect.map(current, (ok) => ok && admitted()),
    });
}

function makeProjectEvidenceBinding(
  release: FeaturePluginRelease,
  host: FeatureEvidenceHost["Service"] | undefined,
  admitted: () => boolean,
  workspaceAccess?: ProjectRepositories.WorkspaceAccess,
): Activation["bindProjectEvidence"] {
  if (!release.evidence?.projectThreads || !host) return undefined;
  return (projectId, current) =>
    host.bindProject({
      projectId,
      // Cursors name their reader. A worker's local ID cannot contain a space.
      workerId: `${release.pluginId} reads`,
      version: "2",
      latestCompaction: release.evidence?.latestCompaction === true,
      ...(workspaceAccess && { workspaceAccess }),
      isCurrent: Effect.map(current, (ok) => ok && admitted()),
    });
}

export function compileFeatureOperations(handlers: unknown, release: FeaturePluginRelease) {
  return new Map(
    validateFeatureOperationHandlers(handlers, release).map((handler) => [
      handler.definition.localId,
      compileOperation(handler),
    ]),
  );
}

// A paired invocation needs revision and coverage data, never local paths, record bodies,
// repository lookups, domain history or a second hop.
function peerEvidence(evidence: FeatureEvidence["Service"]): FeatureEvidence["Service"] {
  const blocked = unavailableEvidence("unavailable");
  return {
    ...blocked,
    readWorkspace: evidence.readWorkspace.pipe(
      Effect.map(
        ({
          scope,
          revision,
          watermark,
          projectArchived,
          threadArchived,
          projectDeleted,
          threadDeleted,
        }) =>
          Object.freeze({
            scope,
            revision,
            watermark,
            projectArchived,
            threadArchived,
            projectDeleted,
            threadDeleted,
            projectTitle: "",
            threadTitle: "",
            workspaceRoot: "",
            cwd: "",
            worktreePath: null,
            branch: null,
          }),
      ),
    ),
    query: (query) =>
      (query.kind === "run" || query.kind === "message") && !query.messageMetadata
        ? evidence.query(query)
        : blocked.query(query),
  };
}

interface DescendantCall {
  readonly invoking: AdmissionThread;
  readonly admitted: WorkerOperationRef;
  readonly requireFileAccess: () => void;
  readonly current: () => boolean;
}

interface HostReads {
  readonly history?: (() => HistoryQueryRunner | undefined) | undefined;
  readonly issues?: Pick<IssueService["Service"], "list"> | undefined;
  readonly pullRequests?:
    | Pick<PullRequestService["Service"], "list" | "repositoryFolders">
    | undefined;
  readonly providers?: Pick<FeatureProviders["Service"], "models"> | undefined;
  readonly previews?: FeaturePreviews.FeaturePreviews["Service"] | undefined;
}

const codeReadUnavailable = () => new FeatureServiceError({ reason: "unavailable" });
/** Only an unproven checkout is named, because someone can repair it. */
const toCodeReadError = ({ reason }: { readonly reason: string }) =>
  reason === "unproven-checkout" ? new FeatureServiceError({ reason }) : codeReadUnavailable();

/** No agents, threads or mount paths: a linked environment may receive this. */
const readHostLoad = (host: HostResources.HostResources["Service"]) =>
  Effect.all([host.read, host.readPressure], { concurrency: "unbounded" }).pipe(
    Effect.map(([snapshot, pressure]): FeatureHostLoad => {
      const level = (kind: HostPressureKind) =>
        pressure.unmeasured.includes(kind) ? "unknown" : pressure[kind];
      return {
        sampledAt: snapshot.sampledAt,
        cpuCount: snapshot.cpuCount,
        cpuUtilization: snapshot.cpuUtilization,
        availableMemoryBytes: snapshot.availableMemoryBytes,
        totalMemoryBytes: snapshot.totalMemoryBytes,
        diskFreeBytes: snapshot.diskFreeBytes ?? null,
        diskTotalBytes: snapshot.diskTotalBytes ?? null,
        pressure: {
          memory: level("memory"),
          cpu: level("cpu"),
          io: level("io"),
          disk: level("disk"),
        },
      };
    }),
  );

const makeHostDispatch = Effect.fn("FeatureRuntime.makeDispatch")(function* (
  activations: ReadonlyMap<string, Activation>,
  isClosed: () => boolean,
  bindings: ReadonlyArray<FeatureToolBinding>,
  { issues, pullRequests, providers, previews, history }: HostReads = {},
) {
  // Read live: a plugin that starts late adds its tools here.
  const tools = bindings;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const checkouts = yield* Effect.serviceOption(CheckoutIdentity.FeatureCheckoutIdentity);
  const repositories = yield* Effect.serviceOption(ProjectRepositories.FeatureProjectRepositories);
  const nativeInputAccess = yield* Effect.serviceOption(NativeInputAccess.NativeInputAccess);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const hostResources = yield* Effect.serviceOption(HostResources.HostResources);
  const environmentId = yield* identity.getEnvironmentId;
  const delegationLinks = (caller: AdmissionThread) =>
    threads.readDelegationLinks({
      threadId: caller.id,
      rootThreadId: caller.lineage.rootThreadId,
      projectId: caller.projectId,
      maxDepth: MAX_DESCENDANT_DEPTH,
    });
  // Carry only the host's read observer and resource reader across the remote boundary, with the
  // tracing context.
  const readContext = (context: Context.Context<never>) =>
    Context.merge(
      hostTracingContext(context),
      Context.pick(ProjectStorageObservation, FeatureHostResources)(context),
    );
  const invoke = Effect.fn("FeatureRuntime.invoke")(function* (
    input: PluginOperationInput,
    principal: FeaturePrincipal,
    tool?: FeatureToolInput,
    delivery?: FeaturePreviews.FeaturePreviewDelivery,
    descendant?: DescendantCall,
  ): Effect.fn.Return<PluginOperationResult, PluginOperationError> {
    const sessionId = principal.sessionId;
    const peer = tool?.peer;
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const failure = (code: PluginOperationError["code"], retryable = false) =>
      new PluginOperationError({ requestId, code, retryable });
    // Scope checks read the project and its threads in one snapshot. Separate reads could pair a
    // project row from before a commit with a thread row from after it.
    const snapshot = <A, R>(reads: Effect.Effect<A, PluginOperationError, R>) =>
      sql.withTransaction(reads).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((error) => (isPluginOperationError(error) ? error : failure("internal"))),
      );
    if (!principal.scopes.includes(AuthOrchestrationReadScope)) return yield* failure("forbidden");
    const request = yield* decodeRequest(input).pipe(
      Effect.mapError(() => failure("invalid-input")),
    );
    if (isClosed()) return yield* failure("unavailable");
    const activation = activations.get(request.pluginId);
    if (!activation) return yield* failure("unavailable");
    if (
      activation.releaseId !== request.releaseId ||
      activation.generation !== request.generation
    ) {
      return yield* failure("incompatible");
    }
    const operation = activation.operations.get(request.operationId);
    if (!operation || operation.version !== request.operationVersion)
      return yield* failure("incompatible");
    const requestScope = request.scope;
    const declared = activation.nativeInput;
    const native = declared ? principal.nativeInput : undefined;
    const stopping = request.operationId === declared?.stop;
    if (
      declared &&
      (!tool ||
        peer ||
        requestScope.type === "project" ||
        requestScope.type === "environment" ||
        !native ||
        native.request.threadId !== requestScope.threadId ||
        native.sessionId !== principal.sessionId ||
        previews?.nativeInputRequests(requestScope.threadId)?.get(native.request.runId) !==
          native.request ||
        // Stop stays available after revocation. Everything else needs the saved grant.
        (!stopping && Option.getOrUndefined(nativeInputAccess)?.current() === undefined) ||
        !(yield* native.isCurrent))
    )
      return yield* failure("forbidden");
    // Each scope reaches only handlers that declared it, so none sees an ID it did not ask for.
    if (operation.scope !== (requestScope.type ?? "thread")) return yield* failure("invalid-scope");
    let workerReplyTooLarge = false;
    const onWorkerReply = (tooLarge: boolean) => {
      workerReplyTooLarge = tooLarge;
    };
    const mapHandlerError =
      (verify: Effect.Effect<void, PluginOperationError>) => (error: FeatureHandlerError) =>
        // A worker's output cap is at most the operation limit, so the caller's advice is the same.
        (workerReplyTooLarge && isUnavailable(error.cause)) ||
        (isResourceError(error.cause) && error.cause.code === "output-limit")
          ? verify.pipe(
              Effect.andThen(
                Effect.fail(
                  new PluginOperationError({
                    requestId,
                    code: "internal",
                    retryable: false,
                    resultTooLarge: true,
                  }),
                ),
              ),
            )
          : isFeatureDomainReadError(error.cause)
            ? Effect.fail(failure(error.cause.reason))
            : isEvidenceError(error.cause)
              ? Effect.fail(
                  failure(error.cause.reason === "invalid-scope" ? "invalid-scope" : "unavailable"),
                )
              : isPluginPreviewError(error.cause)
                ? Effect.fail(
                    failure(
                      error.cause.code === "ended"
                        ? "cancelled"
                        : error.cause.code === "capture" ||
                            error.cause.code === "limit" ||
                            error.cause.code === "input-uncertain"
                          ? "unavailable"
                          : error.cause.code,
                      error.cause.code === "capture",
                    ),
                  )
                : operation.encodeError(error.cause).pipe(
                    Effect.flatMap(decodeJson),
                    Effect.mapError(() => failure("internal")),
                    Effect.tap(() => verify),
                    Effect.flatMap((pluginError) =>
                      Effect.fail(
                        new PluginOperationError({
                          requestId: request.requestId,
                          code: "plugin-error",
                          retryable: false,
                          pluginError,
                        }),
                      ),
                    ),
                  );
    const encodeResult = (value: unknown) =>
      operation.encode(value).pipe(
        Effect.flatMap(decodeUnboundedJson),
        Effect.mapError(() => failure("internal")),
        Effect.filterOrFail(
          fitsPluginOperation,
          () =>
            new PluginOperationError({
              requestId,
              code: "internal",
              retryable: false,
              resultTooLarge: true,
            }),
        ),
      );
    // A plugin may use a worker even if its operation can also answer without one.
    // Carry that dependency through result and error encoding, including delegated reads.
    let needsFiles = false;
    const requireFileAccess = () => {
      needsFiles = true;
      descendant?.requireFileAccess();
    };
    const isCurrent = () =>
      !isClosed() &&
      (!needsFiles || principal.scopes.includes(AuthFilesystemReadScope)) &&
      activation.scope.state._tag !== "Closed" &&
      activations.get(request.pluginId) === activation &&
      principal.sessionId === sessionId &&
      (!native ||
        stopping ||
        previews?.nativeInputRequests(native.request.threadId)?.get(native.request.runId) ===
          native.request) &&
      principal.scopes.includes(AuthOrchestrationReadScope) &&
      (!descendant || descendant.current());
    const storageReader =
      peer?.mode === "incoming"
        ? unavailableProjectStorage.reader
        : (activation.projectStorage ?? unavailableProjectStorage).reader;

    // A linked environment or a delegating parent was granted one thread, not its whole project.
    const projectEvidence = (
      projectId: ProjectId,
      verify: Effect.Effect<void, PluginOperationError>,
      lifetime: Scope.Scope,
    ) =>
      activation.bindProjectEvidence === undefined
        ? unavailableProjectEvidence("undeclared")
        : peer?.mode === "incoming" || descendant
          ? unavailableProjectEvidence("unavailable")
          : activation.bindProjectEvidence(
              projectId,
              Effect.isSuccess(verify).pipe(
                Effect.map((ok) => ok && lifetime.state._tag !== "Closed" && isCurrent()),
              ),
            );

    const projectExecution = Effect.fn("FeatureRuntime.projectExecution")(function* (
      projectScope: PluginProjectScope,
    ) {
      if (projectScope.environmentId !== environmentId) return yield* failure("invalid-scope");
      const found = yield* projects
        .get(projectScope.projectId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (
        Option.isNone(found) ||
        found.value.projectId !== projectScope.projectId ||
        found.value.archivedAt !== null ||
        found.value.deletedAt !== null
      )
        return yield* failure("invalid-scope");
      const project = found.value;
      const lifetime = yield* Effect.scope;
      const serviceUnavailable = () => new FeatureServiceError({ reason: "unavailable" });
      const verifyProject = verifyAdmittedProject(project, projects, Effect.sync(isCurrent));
      const verifyDelivery = verifyProject.pipe(
        Effect.asVoid,
        Effect.mapError(() => failure("unavailable")),
      );
      // The project row and its registered repositories are the authority. No thread is read.
      const reads =
        activation.queryWorker !== undefined &&
        Option.isSome(checkouts) &&
        Option.isSome(repositories) &&
        principal.scopes.includes(AuthFilesystemReadScope)
          ? {
              query: activation.queryWorker,
              onWorkerReply,
              project,
              verifyProject: verifyProject.pipe(
                Effect.filterOrFail(
                  () =>
                    lifetime.state._tag !== "Closed" &&
                    principal.scopes.includes(AuthFilesystemReadScope),
                  serviceUnavailable,
                ),
                Effect.tap(() => Effect.sync(requireFileAccess)),
              ),
              checkouts: checkouts.value,
              repositories: repositories.value,
              withholdOthers: activation.projectFolder === true,
            }
          : undefined;
      const queries = reads && {
        ...makeProjectWorkerQueries(reads),
        ...(activation.projectWorktrees &&
          peer?.mode !== "incoming" &&
          makeProjectWorktreeQueries(reads)),
        ...(activation.projectFolder && peer?.mode !== "incoming" && makeProjectFolderRead(reads)),
      };
      const decoded = yield* operation
        .decode(request.input)
        .pipe(Effect.mapError(() => failure("invalid-input")));
      if (!isCurrent()) return yield* failure("unavailable");
      const scope = Object.freeze({
        type: "project" as const,
        environmentId,
        projectId: project.projectId,
      });
      const invocationCurrent = Effect.serviceOption(FeatureServiceInvocation).pipe(
        Effect.map(
          (context) =>
            Option.isSome(context) &&
            context.value.scope === scope &&
            lifetime.state._tag !== "Closed" &&
            isCurrent(),
        ),
      );
      const invocation = FeatureServiceInvocation.of({
        scope,
        ...(activation.hasGenerationTasks &&
          peer?.mode !== "incoming" &&
          !descendant &&
          providers && {
            generationModels: readGenerationModels(
              project.projectId,
              providers,
              Effect.isSuccess(verifyAdmittedProject(project, projects, invocationCurrent)),
            ).pipe(Effect.mapError(serviceUnavailable)),
          }),
        ...(activation.openIssues &&
          peer?.mode !== "incoming" &&
          issues && {
            readOpenIssues: readOpenIssues(
              project,
              projects,
              issues,
              Option.getOrUndefined(repositories),
              invocationCurrent,
              activation.projectFolder === true,
            ),
          }),
        ...(activation.openPullRequests &&
          peer?.mode !== "incoming" &&
          pullRequests && {
            readOpenPullRequests: readOpenPullRequests(
              project,
              projects,
              pullRequests,
              Option.getOrUndefined(repositories),
              invocationCurrent,
            ),
          }),
        principal: Object.freeze({ sessionId: principal.sessionId }),
        pluginId: request.pluginId,
        consumerPluginId: request.pluginId,
        ...queries,
      });
      // The declaration excludes thread evidence from project operations.
      const handle = operation.handle as (
        input: unknown,
      ) => Effect.Effect<unknown, unknown, FeatureOperationServices<"project">>;
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The admitted remote's error is validated with its declared codec below.
      const value = yield* Effect.suspend(() => handle(decoded)).pipe(
        Effect.mapError((cause) => new FeatureHandlerError({ cause })),
        Effect.provideService(FeatureServiceInvocation, invocation),
        Effect.provideService(FeatureProjectStorage, storageReader),
        Effect.provideService(
          FeatureProjectEvidence,
          projectEvidence(project.projectId, verifyDelivery, lifetime),
        ),
        // Finish plugin cleanup before checking the project for delivery.
        Effect.scoped,
        // The erased registry also holds thread handlers. Drop ambient services so a project
        // handler cannot reach a FeatureInvocation or any other host capability.
        Effect.updateContext<never, never>(readContext),
        Effect.catchTags({ FeatureHandlerError: mapHandlerError(verifyDelivery) }),
      );
      const encoded = yield* encodeResult(value);
      yield* verifyDelivery;
      return { requestId: request.requestId, value: encoded };
    });

    const environmentExecution = Effect.fn("FeatureRuntime.environmentExecution")(function* (
      environmentScope: PluginEnvironmentScope,
    ) {
      if (environmentScope.environmentId !== environmentId) return yield* failure("invalid-scope");
      // A delegating parent was granted one thread, never the environment. A linked environment
      // reaches only a tool declared for it, which the tool dispatch has checked.
      const incoming = peer?.mode === "incoming";
      if ((peer && !incoming) || descendant) return yield* failure("forbidden");
      const verifyDelivery = Effect.suspend(() =>
        isCurrent() ? Effect.void : Effect.fail(failure("unavailable")),
      );
      const decoded = yield* operation
        .decode(request.input)
        .pipe(Effect.mapError(() => failure("invalid-input")));
      yield* verifyDelivery;
      const handle = operation.handle as (
        input: unknown,
      ) => Effect.Effect<unknown, unknown, FeatureOperationServices<"environment">>;
      const queryHistory = incoming ? undefined : activation.historySearch && history?.();
      let open = true;
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The admitted remote's error is validated with its declared codec below.
      const value = yield* Effect.suspend(() => handle(decoded)).pipe(
        Effect.mapError((cause) => new FeatureHandlerError({ cause })),
        Effect.provideService(
          FeatureHistory,
          queryHistory &&
            ((query) =>
              Effect.suspend(() =>
                open && isCurrent()
                  ? queryHistory(query)
                  : Effect.fail({ reason: "unavailable" as const }),
              )),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            open = false;
          }),
        ),
        Effect.provideService(FeatureServiceInvocation, {
          scope: Object.freeze({ type: "environment" as const, environmentId }),
          principal: Object.freeze({ sessionId: principal.sessionId }),
          pluginId: request.pluginId,
          consumerPluginId: request.pluginId,
        }),
        Effect.provideService(FeatureProjectStorage, storageReader),
        Effect.scoped,
        // As for a project handler: no ambient thread, project or host capability.
        Effect.updateContext<never, never>(readContext),
        Effect.catchTags({ FeatureHandlerError: mapHandlerError(verifyDelivery) }),
      );
      const encoded = yield* encodeResult(value);
      yield* verifyDelivery;
      return { requestId: request.requestId, value: encoded };
    });

    const threadExecution = (threadScope: PluginOperationScope) => {
      const readScope = Effect.gen(function* () {
        if (threadScope.environmentId !== environmentId) return yield* failure("invalid-scope");
        const project = yield* projects
          .get(threadScope.projectId)
          .pipe(Effect.mapError(() => failure("internal")));
        if (Option.isNone(project) || project.value.projectId !== threadScope.projectId)
          return yield* failure("invalid-scope");
        const thread = yield* threads
          .findThread(threadScope.threadId)
          .pipe(Effect.mapError(() => failure("internal")));
        if (
          thread === null ||
          thread.id !== threadScope.threadId ||
          thread.deletedAt !== null ||
          project.value.deletedAt !== null ||
          (tool?.requireProjectRoot && thread.worktreePath !== null) ||
          thread.projectId !== project.value.projectId ||
          ((operation.requiresCheckout || tool || descendant) &&
            (thread.archivedAt !== null || project.value.archivedAt !== null))
        ) {
          return yield* failure("invalid-scope");
        }
        return { project: project.value, thread };
      });
      return Effect.gen(function* () {
        const incoming = peer?.mode === "incoming";
        const filesAllowed = () => !incoming && principal.scopes.includes(AuthFilesystemReadScope);
        if (operation.requiresCheckout && !filesAllowed()) return yield* failure("forbidden");
        const { project, thread } = yield* snapshot(readScope);
        const lifetime = yield* Effect.scope;
        const active = () => lifetime.state._tag !== "Closed" && isCurrent();
        const authority = !filesAllowed()
          ? undefined
          : yield* authorizeWorkerRead<
              ProjectStore.ProjectStoreV2Error | ProjectionStore.ProjectionStoreV2Error
            >(
              {
                findProject: (id) => projects.get(id).pipe(Effect.map(Option.getOrNull)),
                findThread: (id) => threads.findThread(id),
                isCurrent: active,
              },
              {
                scopes: principal.scopes,
                environmentId,
                requestedEnvironmentId: threadScope.environmentId,
                project,
                invoking: descendant?.invoking ?? thread,
                ...(descendant && {
                  target: thread,
                  consent: {
                    hop: "local",
                    declared: true,
                    admitted: descendant.admitted,
                    requested: request,
                  },
                }),
              },
            ).pipe(Effect.mapError(() => failure("unavailable")));
        // Both the task and the child's lineage must still identify this delegation.
        const verifyLink = Effect.gen(function* () {
          if (!descendant) return;
          const links = yield* delegationLinks(descendant.invoking).pipe(
            Effect.mapError(() => failure("unavailable")),
          );
          if (
            !links.some(
              (link) =>
                link.threadId === thread.id &&
                link.parentThreadId === thread.lineage.parentThreadId,
            )
          )
            return yield* failure("invalid-scope");
        });
        const verifyWorker = Effect.gen(function* () {
          if (!active()) return yield* failure("unavailable");
          if (!authority || !filesAllowed()) return yield* failure("forbidden");
          yield* snapshot(
            Effect.andThen(
              verifyLink,
              authority.verify.pipe(Effect.mapError(() => failure("unavailable"))),
            ),
          );
          if (!active()) return yield* failure("unavailable");
          if (!filesAllowed()) return yield* failure("forbidden");
        });
        const sameCheckout = Effect.gen(function* () {
          const latest = yield* readScope;
          if (
            latest.project.archivedAt !== project.archivedAt ||
            !Equal.equals(latest.thread.archivedAt, thread.archivedAt) ||
            latest.project.createdAt !== project.createdAt ||
            latest.project.workspaceRoot !== project.workspaceRoot ||
            !sameAdmittedThread(latest.thread, thread)
          )
            return yield* failure("invalid-scope");
          yield* verifyLink;
        });
        const verifyCheckout = Effect.gen(function* () {
          if (descendant && authority) yield* verifyWorker;
          else yield* snapshot(sameCheckout);
          if (!active()) return yield* failure("unavailable");
          if (operation.requiresCheckout && !filesAllowed()) return yield* failure("forbidden");
        });
        const verifyFileRead = verifyWorker.pipe(Effect.tap(() => Effect.sync(requireFileAccess)));
        const queryProjectWorker =
          activation.queryWorker !== undefined &&
          Option.isSome(checkouts) &&
          Option.isSome(repositories) &&
          authority?.admission.admitted
            ? makeThreadWorkerQuery({
                query: activation.queryWorker,
                onWorkerReply,
                scope: threadScope,
                projectFolder: activation.projectFolder === true,
                workspaceRoot: project.workspaceRoot,
                worktreePath: thread.worktreePath,
                verifyScope: verifyFileRead,
                checkouts: checkouts.value,
                repositories: repositories.value,
              })
            : undefined;
        const worktreeReads =
          activation.projectWorktrees &&
          !incoming &&
          !descendant &&
          queryProjectWorker &&
          activation.queryWorker &&
          Option.isSome(repositories)
            ? makeProjectWorktreeQueries({
                query: activation.queryWorker,
                onWorkerReply,
                project,
                repositories: repositories.value,
                verifyProject: verifyFileRead.pipe(
                  Effect.mapError(codeReadUnavailable),
                  Effect.andThen(verifyAdmittedProject(project, projects, Effect.sync(active))),
                ),
              })
            : undefined;
        // A thread working in the project's own folder may list it when that folder is no checkout.
        // The listing names files and repositories only; it never grants a worker read of the folder.
        const folderRead =
          activation.projectFolder &&
          !incoming &&
          !descendant &&
          queryProjectWorker &&
          thread.worktreePath === null &&
          Option.isSome(repositories)
            ? makeProjectFolderRead({
                repositories: repositories.value,
                verifyProject: verifyFileRead.pipe(
                  Effect.andThen(snapshot(sameCheckout)),
                  Effect.mapError(codeReadUnavailable),
                  Effect.andThen(verifyAdmittedProject(project, projects, Effect.sync(active))),
                ),
              })
            : undefined;
        const decoded = yield* operation
          .decode(request.input)
          .pipe(Effect.mapError(() => failure("invalid-input")));
        const scope = Object.freeze({
          environmentId,
          projectId: project.projectId,
          threadId: thread.id,
        });
        const readThreadContext = Effect.suspend(() =>
          active()
            ? Effect.succeed(
                Object.freeze({
                  ...scope,
                  projectTitle: incoming ? "" : project.title.slice(0, 2048),
                  threadTitle: incoming ? "" : thread.title.slice(0, 2048),
                }),
              )
            : Effect.interrupt,
        );
        const principalIdentity = Object.freeze({ sessionId });
        const boundPreviews =
          previews === undefined || incoming || descendant
            ? previewsUnavailable
            : yield* previews.bind({
                pluginId: request.pluginId,
                generation: activation.generation,
                scope,
                operationId: request.requestId,
                ...(native && { nativeInput: native, stopping }),
                delivery,
              });
        const unavailable = () => new FeatureDomainReadError({ reason: "unavailable" });
        const withinInvocation = Effect.fn("FeatureInvocation.withinInvocation")(function* <A>(
          read: () => Effect.Effect<A, FeatureDomainReadError>,
        ) {
          const context = yield* Effect.serviceOption(FeatureInvocation);
          if (
            !active() ||
            Option.isNone(context) ||
            context.value.scope !== scope ||
            thread.archivedAt !== null ||
            project.archivedAt !== null
          )
            return yield* unavailable();
          const verify = verifyCheckout.pipe(Effect.mapError(unavailable));
          yield* verify;
          const result = yield* Effect.acquireUseRelease(
            Effect.forkIn(Effect.suspend(read), lifetime),
            Fiber.join,
            Fiber.interrupt,
          );
          yield* verify;
          return result;
        });
        const targetTool = (id: string) =>
          tools.find(
            (binding) =>
              binding.pluginId === request.pluginId &&
              binding.releaseId === request.releaseId &&
              binding.generation === request.generation &&
              binding.declaration.localId === id &&
              binding.isCurrent(),
          );
        const readDescendantTool: NonNullable<
          FeatureInvocation["Service"]["readDescendantTool"]
        > = ({ threadId, toolId, input }) =>
          withinInvocation(() =>
            Effect.gen(function* () {
              const binding = targetTool(toolId);
              if (
                !binding ||
                binding.declaration.access !== "read" ||
                !binding.declaration.descendantRead ||
                binding.declaration.resultMedia !== undefined
              )
                return yield* unavailable();
              const admitted = {
                pluginId: binding.pluginId,
                releaseId: binding.releaseId,
                generation: binding.generation,
                operationId: binding.declaration.operationId,
                operationVersion: binding.version,
              };
              const result = yield* invoke(
                {
                  ...admitted,
                  requestId,
                  scope: { environmentId, projectId: scope.projectId, threadId },
                  input,
                },
                principal,
                undefined,
                undefined,
                {
                  invoking: thread,
                  admitted,
                  requireFileAccess,
                  current: () => active() && binding.isCurrent(),
                },
              ).pipe(
                Effect.updateContext<never, never>(hostTracingContext),
                Effect.mapError(unavailable),
              );
              return result.value;
            }),
          );
        const peerReads: Pick<FeatureInvocation["Service"], "listPeers" | "readPeer"> =
          peer?.mode === "outgoing"
            ? {
                listPeers: () => withinInvocation(() => peer.reads.listPeers()),
                readPeer: (target) =>
                  withinInvocation(() =>
                    Effect.gen(function* () {
                      const binding = targetTool(target.toolId);
                      if (
                        target.environmentId === environmentId ||
                        !binding ||
                        binding.declaration.access !== "read" ||
                        !binding.declaration.linkedEnvironments ||
                        binding.declaration.resultMedia !== undefined
                      )
                        return yield* unavailable();
                      const validate = (codec: Schema.Codec<unknown, unknown>, value: unknown) =>
                        decodeJson(value).pipe(
                          Effect.flatMap(Schema.decodeUnknownEffect(Schema.toEncoded(codec))),
                          Effect.flatMap(decodeJson),
                          Effect.mapError(unavailable),
                        );
                      const input = yield* validate(binding.input, target.input);
                      const value = yield* peer.reads.readPeer({ ...target, input });
                      if (!binding.isCurrent()) return yield* unavailable();
                      return yield* validate(binding.output, value);
                    }),
                  ),
              }
            : {};
        const readEnvironment =
          incoming || descendant || Option.isNone(environment)
            ? undefined
            : withinInvocation(() =>
                environment.value.getDescriptor.pipe(
                  Effect.map(({ label }) => Object.freeze({ environmentId, label })),
                ),
              );
        const canReadDescendants = () =>
          !incoming &&
          !descendant &&
          tools.some(
            (binding) =>
              binding.pluginId === request.pluginId &&
              binding.releaseId === request.releaseId &&
              binding.generation === request.generation &&
              binding.declaration.descendantRead === true &&
              binding.isCurrent(),
          );
        const readDelegationLinks = withinInvocation(() =>
          Effect.gen(function* () {
            if (!canReadDescendants()) return yield* unavailable();
            const rows = yield* delegationLinks(thread).pipe(Effect.mapError(unavailable));
            if (!canReadDescendants()) return yield* unavailable();
            return freezeDecodedInput({
              links: rows.slice(0, MAX_DELEGATION_LINKS),
              partial:
                rows.length > MAX_DELEGATION_LINKS ||
                rows.some((row) => row.depth === MAX_DESCENDANT_DEPTH),
            });
          }),
        );
        if (descendant) yield* verifyCheckout;
        if (!active()) return yield* failure("unavailable");
        if (operation.requiresCheckout && !filesAllowed()) return yield* failure("forbidden");
        const workspace =
          operation.requiresCheckout && activation.projectFolder
            ? Option.isSome(repositories)
              ? yield* repositories.value
                  .workspaceAccess(project.projectId, thread.worktreePath)
                  .pipe(Effect.mapError(() => failure("unavailable")))
              : yield* failure("unavailable")
            : undefined;
        if (!active()) return yield* failure("unavailable");
        const scopedEvidence =
          activation.bindEvidence?.(
            scope,
            verifyCheckout.pipe(Effect.match({ onFailure: () => false, onSuccess: active })),
            authority?.admission.admitted === true,
          ) ?? unavailableEvidence("undeclared");
        const readCheckpointFileVersion = scopedEvidence.readCheckpointFileVersion;
        const boundEvidence =
          readCheckpointFileVersion === undefined
            ? scopedEvidence
            : {
                ...scopedEvidence,
                readCheckpointFileVersion: Effect.fn("FeatureRuntime.readCheckpointFileVersion")(
                  (query: Parameters<typeof readCheckpointFileVersion>[0]) =>
                    verifyFileRead.pipe(
                      Effect.matchEffect({
                        onFailure: () => Effect.succeed({ _tag: "unavailable" as const }),
                        onSuccess: () =>
                          readCheckpointFileVersion(query).pipe(
                            Effect.flatMap((result) =>
                              verifyFileRead.pipe(
                                Effect.match({
                                  onFailure: () => ({ _tag: "stale" as const }),
                                  onSuccess: () => result,
                                }),
                              ),
                            ),
                          ),
                      }),
                    ),
                ),
              };
        const readWorkspaceWithRepositories =
          authority?.admission.admitted && Option.isSome(repositories) && activation.bindEvidence
            ? Effect.gen(function* () {
                yield* verifyFileRead;
                const workspace = yield* boundEvidence.readWorkspace;
                const listed = yield* repositories.value.threadRepositories({
                  scope,
                  threadCheckoutOnly: false,
                  projectFolder: activation.projectFolder === true,
                });
                yield* verifyFileRead;
                return freezeDecodedInput({ ...workspace, repositories: listed });
              }).pipe(
                Effect.mapError((error) =>
                  isEvidenceError(error)
                    ? error
                    : new FeatureEvidenceError({ reason: "unavailable" }),
                ),
              )
            : undefined;
        const evidence = incoming
          ? peerEvidence(boundEvidence)
          : descendant && !authority
            ? {
                ...unavailableEvidence("unavailable"),
                readWorkspace: boundEvidence.readWorkspace,
                query: boundEvidence.query,
                readRecord: boundEvidence.readRecord,
                ...(boundEvidence.readLatestCompaction && {
                  readLatestCompaction: boundEvidence.readLatestCompaction,
                }),
                ...(boundEvidence.readRecords && { readRecords: boundEvidence.readRecords }),
                readChanges: boundEvidence.readChanges,
              }
            : readWorkspaceWithRepositories === undefined
              ? boundEvidence
              : { ...boundEvidence, readWorkspaceWithRepositories };
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The admitted remote's error is validated with its declared codec below.
        const value = yield* Effect.suspend(() => operation.handle(decoded)).pipe(
          Effect.mapError((cause) => new FeatureHandlerError({ cause })),
          Effect.provideService(FeatureEvidence, evidence),
          Effect.provideService(
            FeatureProjectEvidence,
            projectEvidence(project.projectId, verifyCheckout, lifetime),
          ),
          Effect.provideService(PublicFeaturePreviews, boundPreviews),
          Effect.provideService(FeatureProjectStorage, storageReader),
          Effect.provideService(FeatureServiceInvocation, {
            scope: Object.freeze({ type: "thread" as const, ...scope }),
            ...worktreeReads,
            ...folderRead,
            principal: principalIdentity,
            pluginId: request.pluginId,
            consumerPluginId: request.pluginId,
          }),
          Effect.provideService(FeatureInvocation, {
            scope,
            principal: principalIdentity,
            readThreadContext,
            readDomainSnapshot:
              (incoming ? undefined : activation.readDomain?.(scope)) ??
              (() => Effect.fail(new FeatureDomainReadError({ reason: "unavailable" }))),
            ...(readEnvironment && { readEnvironment }),
            ...peerReads,
            ...(activation.hasGenerationTasks &&
              !incoming &&
              !descendant &&
              project.archivedAt === null &&
              thread.archivedAt === null &&
              providers && {
                generationModels: readGenerationModels(
                  project.projectId,
                  providers,
                  Effect.gen(function* () {
                    const context = yield* Effect.serviceOption(FeatureInvocation);
                    if (Option.isNone(context) || context.value.scope !== scope || !active())
                      return false;
                    return yield* verifyCheckout.pipe(Effect.isSuccess);
                  }),
                ),
              }),
            ...(canReadDescendants() && { readDescendantTool, readDelegationLinks }),
            ...(queryProjectWorker && { queryProjectWorker }),
            ...(operation.requiresCheckout
              ? {
                  checkout: Object.freeze({
                    workspaceRoot: project.workspaceRoot,
                    worktreePath: thread.worktreePath,
                  }),
                }
              : {}),
          }),
          Effect.scoped,
          Effect.updateContext<never, never>(readContext),
          Effect.catchTags({ FeatureHandlerError: mapHandlerError(verifyCheckout) }),
        );
        const encoded = yield* encodeResult(value);
        if (workspace) yield* workspace.verify.pipe(Effect.mapError(() => failure("unavailable")));
        yield* verifyCheckout;
        return { requestId: request.requestId, value: encoded };
      });
    };
    // Linked checkout admission alone can take 20s. Leave other tools and caller deadlines intact.
    const worktreeRead =
      activation.projectWorktrees &&
      tool &&
      !descendant &&
      peer?.mode !== "incoming" &&
      typeof request.input === "object" &&
      request.input !== null &&
      ((request.operationId === IntelligencePlugins.codeQuery.localId &&
        "worktreeId" in request.input) ||
        (request.operationId === "code-repositories" &&
          "worktrees" in request.input &&
          request.input.worktrees === true));
    let ended = false;
    const execute = (
      requestScope.type === "project"
        ? projectExecution(requestScope)
        : requestScope.type === "environment"
          ? environmentExecution(requestScope)
          : threadExecution(requestScope)
    ).pipe(
      Effect.provideService(
        FeatureHostResources,
        activation.hostResources && Option.isSome(hostResources)
          ? Effect.suspend(() =>
              !ended && isCurrent()
                ? readHostLoad(hostResources.value)
                : Effect.fail({ reason: "unavailable" as const }),
            )
          : undefined,
      ),
      Effect.ensuring(
        Effect.sync(() => {
          ended = true;
        }),
      ),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration:
          request.deadlineMs ??
          (worktreeRead ? PLUGIN_OPERATION_MAX_DEADLINE_MS : PLUGIN_OPERATION_DEFAULT_DEADLINE_MS),
        orElse: () => Effect.fail(failure("deadline", true)),
      }),
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
        const error = Cause.findErrorOption(cause);
        return Option.isSome(error) && isPluginOperationError(error.value)
          ? Effect.fail(error.value)
          : Effect.fail(failure("internal"));
      }),
    );
    // A plugin can interrupt its own fiber or lose it when the host closes. Only interruption
    // of the caller awaiting that fiber should cancel the enclosing native read.
    return yield* Effect.acquireUseRelease(
      Effect.forkIn(
        native && !stopping
          ? Effect.raceFirst(
              execute,
              Deferred.await(native.request.cancelled).pipe(
                Effect.andThen(Effect.fail(failure("cancelled"))),
              ),
            )
          : execute,
        activation.scope,
      ),
      (fiber) =>
        Fiber.await(fiber).pipe(
          Effect.flatMap((exit) =>
            Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
              ? Effect.fail(failure("unavailable"))
              : exit,
          ),
        ),
      Fiber.interrupt,
    );
  });
  /** The checks every host code read shares: the active provider, the caller and the project. */
  const admitCodeRead = Effect.fn("FeatureRuntime.admitCodeRead")(function* (
    provider: CodeProvider,
    scope: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
    principal: FeaturePrincipal,
    isSessionCurrent: Effect.Effect<boolean>,
  ) {
    const activation = activations.get(provider.pluginId);
    const operation = activation?.operations.get(IntelligencePlugins.codeQuery.localId);
    if (
      scope.environmentId !== environmentId ||
      !activation?.queryWorker ||
      activation.releaseId !== provider.releaseId ||
      activation.generation !== provider.generation ||
      operation?.version !== IntelligencePlugins.codeQuery.version ||
      operation.scope !== IntelligencePlugins.codeQuery.scope ||
      Option.isNone(checkouts) ||
      Option.isNone(repositories)
    )
      return yield* codeReadUnavailable();
    const sessionId = principal.sessionId;
    const current = Effect.map(
      isSessionCurrent,
      (active) =>
        active &&
        !isClosed() &&
        activation.scope.state._tag !== "Closed" &&
        activations.get(provider.pluginId) === activation &&
        principal.sessionId === sessionId &&
        principal.scopes.includes(AuthOrchestrationReadScope) &&
        principal.scopes.includes(AuthFilesystemReadScope),
    );
    if (!(yield* current)) return yield* codeReadUnavailable();
    const project = yield* projects.get(scope.projectId).pipe(Effect.mapError(codeReadUnavailable));
    if (
      Option.isNone(project) ||
      project.value.projectId !== scope.projectId ||
      project.value.archivedAt !== null ||
      project.value.deletedAt !== null
    )
      return yield* codeReadUnavailable();
    return {
      project: project.value,
      verifyProject: verifyAdmittedProject(project.value, projects, current),
      query: activation.queryWorker,
      projectWorktrees: activation.projectWorktrees === true,
      projectFolder: activation.projectFolder === true,
      checkouts: checkouts.value,
      repositories: repositories.value,
    };
  });
  const queryProjectRoot: FeatureRuntime["Service"]["queryProjectRoot"] = Effect.fn(
    "FeatureRuntime.queryProjectRoot",
  )(function* (provider, scope, principal, isSessionCurrent, workerId, resourceId, input) {
    const { projectFolder, ...admitted } = yield* admitCodeRead(
      provider,
      scope,
      principal,
      isSessionCurrent,
    );
    const queries = makeProjectWorkerQueries({ ...admitted, withholdOthers: projectFolder });
    const value = yield* decodeJson(input).pipe(Effect.mapError(codeReadUnavailable));
    return yield* queries.queryProjectRoot(workerId, resourceId, value);
  });
  const bindRepositories: FeatureRuntime["Service"]["bindRepositories"] = Effect.fn(
    "FeatureRuntime.bindRepositories",
  )(function* (provider, { threadId, ...scope }, principal, isSessionCurrent) {
    const { projectFolder: _, ...admitted } = yield* admitCodeRead(
      provider,
      scope,
      principal,
      isSessionCurrent,
    );
    const { project, verifyProject, repositories } = admitted;
    const thread =
      threadId === undefined
        ? undefined
        : yield* threads.findThread(threadId).pipe(Effect.mapError(codeReadUnavailable));
    if (
      thread === null ||
      (thread &&
        (thread.projectId !== project.projectId ||
          thread.deletedAt !== null ||
          thread.archivedAt !== null))
    )
      return yield* codeReadUnavailable();
    const verifyWorktreeScope = Effect.gen(function* () {
      if (thread) {
        const current = yield* threads
          .findThread(thread.id)
          .pipe(Effect.mapError(codeReadUnavailable));
        if (
          !current ||
          !sameAdmittedThread(current, thread) ||
          current.archivedAt !== null ||
          current.deletedAt !== null
        )
          return yield* codeReadUnavailable();
      }
      return yield* verifyProject;
    });
    const worktreePath = thread?.worktreePath ?? null;
    const guarded = <A>(read: Effect.Effect<A, { readonly reason: string }>) =>
      verifyProject.pipe(
        Effect.andThen(read),
        Effect.tap(() => verifyProject),
        Effect.mapError(toCodeReadError),
      );
    const list = (repositoryId?: string) =>
      guarded<ReadonlyArray<BoundRepository>>(
        thread
          ? repositories.threadRepositories({
              scope: { ...scope, threadId: thread.id },
              ...(repositoryId !== undefined && { repositoryId }),
              threadCheckoutOnly: false,
              projectFolder: true,
            })
          : repositories
              .projectRepositories(project, repositoryId, true)
              .pipe(
                Effect.map((listed) =>
                  listed.filter(({ checkoutUnavailable }) => checkoutUnavailable !== true),
                ),
              ),
      );
    return {
      checkoutPath: worktreePath ?? project.workspaceRoot,
      ...(admitted.projectWorktrees && {
        worktrees: makeProjectWorktreeQueries({
          ...admitted,
          verifyProject: verifyWorktreeScope,
        }),
        resolveWorktree: (id: string) =>
          verifyWorktreeScope.pipe(
            Effect.flatMap((current) => repositories.projectWorktrees(current, id)),
            Effect.map(({ worktrees }) => worktrees.find((row) => row.id === id)?.root),
            Effect.tap(() => verifyWorktreeScope),
            Effect.mapError(codeReadUnavailable),
          ),
      }),
      list,
      choices: guarded(repositories.isPlainFolder(worktreePath ?? project.workspaceRoot)).pipe(
        Effect.flatMap((plain) => (plain ? list() : Effect.undefined)),
      ),
      query: Effect.fn("FeatureRuntime.queryRepository")(
        function* (workerId, resourceId, input, repositoryId) {
          const value = yield* decodeJson(input).pipe(Effect.mapError(codeReadUnavailable));
          if (!thread)
            return yield* makeProjectWorkerQueries({
              ...admitted,
              withholdOthers: true,
            }).queryProjectRepository(workerId, resourceId, value, repositoryId);
          return yield* makeThreadWorkerQuery({
            query: admitted.query,
            scope: { ...scope, threadId: thread.id },
            projectFolder: true,
            workspaceRoot: project.workspaceRoot,
            worktreePath,
            verifyScope: verifyProject.pipe(Effect.asVoid),
            checkouts: admitted.checkouts,
            repositories,
          })(workerId, resourceId, value, repositoryId).pipe(Effect.mapError(toCodeReadError));
        },
      ),
    };
  });
  return {
    invoke,
    queryProjectRoot,
    bindRepositories,
    ...makeToolDispatch(tools, environmentId, projects, threads, invoke, previews),
  };
});

/** Direct calls cannot say they come from a tool, a linked environment or a delegated thread. */
export const makeFeatureDispatch = (...input: Parameters<typeof makeHostDispatch>) =>
  makeHostDispatch(...input).pipe(
    Effect.map(({ invoke, ...dispatch }) => ({
      invoke: (request: PluginOperationInput, principal: FeaturePrincipal) =>
        invoke(request, principal),
      ...dispatch,
    })),
  );

export const makeFeatureInvoker = (
  activations: ReadonlyMap<string, Activation>,
  isClosed: () => boolean,
  reads?: HostReads,
) => makeHostDispatch(activations, isClosed, [], reads).pipe(Effect.map(({ invoke }) => invoke));

export const layerFromSelection = (
  selection: unknown,
  remoteLoader: FeatureRemoteLoader = loadRemote,
  providerPlugins: ReadonlyArray<FeaturePluginIdentity> = [],
) =>
  Layer.effect(
    FeatureRuntime,
    make(selection, remoteLoader, providerPlugins).pipe(
      // A failed start must not leave plugin thread policies waiting for activation.
      Effect.onError(() =>
        Effect.serviceOption(ThreadPolicyRegistry).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (r) => r.finish })),
        ),
      ),
    ),
  );

export const layerEmpty = Layer.succeed(FeatureRuntime, {
  catalog: [],
  catalogChanges: Stream.empty,
  retry: Effect.fn("FeatureRuntime.retry")(() => Effect.succeed("unavailable" as const)),
  distributionThreadPolicyDefaultAvailable: Effect.succeed(false),
  tools: [],
  queryProjectRoot: Effect.fn("FeatureRuntime.queryProjectRoot")(() =>
    Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
  ),
  bindRepositories: Effect.fn("FeatureRuntime.bindRepositories")(() =>
    Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
  ),
  invokeTool: Effect.fn("FeatureRuntime.invokeTool")(({ requestId }: FeatureToolInput) =>
    Effect.fail(new PluginOperationError({ requestId, code: "unavailable", retryable: false })),
  ),
  invokeCommandTool: Effect.fn("FeatureRuntime.invokeCommandTool")(
    ({ requestId, commandId }: Parameters<ToolDispatch["invokeCommandTool"]>[0]) =>
      Effect.fail(
        new PluginCommandError({
          requestId,
          commandId,
          code: "unavailable",
          retryable: false,
        }),
      ),
  ),
  invoke: Effect.fn("FeatureRuntime.invoke")(({ requestId }: PluginOperationInput) =>
    Effect.fail(new PluginOperationError({ requestId, code: "unavailable", retryable: false })),
  ),
  subscribe: ({ requestId }: PluginSubscriptionInput) =>
    Stream.fail(new PluginSubscriptionError({ requestId, code: "unavailable", retryable: false })),
  watchProjectCollection: ({ requestId }) =>
    Stream.fail(new PluginSubscriptionError({ requestId, code: "unavailable", retryable: false })),
  refusedFolders: noRefusedFolders,
});

export class InstalledFeatures extends Context.Reference<FeatureInstallation | undefined>(
  "t3/plugins/InstalledFeatures",
  { defaultValue: () => undefined },
) {}

const layerInstalledSelection = Layer.effect(
  InstalledFeatures,
  Effect.gen(function* () {
    if ((yield* HostProcess.Environment).T3CODE_FEATURE_PLUGINS !== undefined) return undefined;
    const { stateDir, featureActivation, packagedPluginDefaults } =
      yield* ServerConfig.ServerConfig;
    yield* Effect.flatMap(
      FeaturePluginInstaller.FeaturePluginInstaller,
      (installer) => installer.prepareFeatureLaunch,
    ).pipe(Effect.provide(FeaturePluginInstaller.layer(stateDir)));
    const installed = yield* readFeatureInstallation(
      stateDir,
      featureActivation,
      packagedPluginDefaults,
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Cannot read the feature plugin selection.", error.problem).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    for (const unavailable of installed?.unavailable ?? []) {
      yield* Effect.logWarning("Selected feature plugin is unavailable.", unavailable);
    }
    return installed;
  }),
);

const layerCompanions = Layer.effect(
  FeatureCompanions,
  Effect.gen(function* () {
    const uses = (yield* InstalledFeatures)?.companionUses ?? new Map<string, never>();
    const root = yield* featureInstallationRoot((yield* ServerConfig.ServerConfig).stateDir);
    const environment = yield* HostProcess.Environment;
    const services =
      yield* Effect.context<
        Effect.Services<
          ReturnType<typeof readFeatureCompanionPins | typeof resolveFeatureCompanion>
        >
      >();
    return Effect.fn("FeatureRuntime.findCompanion")(function* (pluginId: string) {
      const use = uses.get(pluginId);
      if (!use) return {};
      const { companionPluginId, environment: names } = use;
      const identity = { pluginId, companionPluginId };
      const set = names.filter((name) => environment[name]);
      if (set.length > 0) {
        return set.length === names.length
          ? { repair: `The companion set by ${names.join(", ")} is damaged or has another digest.` }
          : {
              problem: companionProblem({
                ...identity,
                state: "partial-override",
                environment: names,
              }),
            };
      }
      // Read on every attempt, so a companion set up since the last one is found without a restart.
      return yield* readFeatureCompanionPins(root).pipe(
        Effect.flatMap((pins) => resolveFeatureCompanion(root, use, pins.get(pluginId))),
        Effect.match({
          onSuccess: (files) =>
            files
              ? {
                  files,
                  repair: companionProblem({
                    ...identity,
                    state: "invalid",
                    reason: "Its files are damaged or missing.",
                  }),
                }
              : { problem: companionProblem({ ...identity, state: "missing" }) },
          onFailure: ({ problem }) => ({
            problem: companionProblem({ ...identity, state: "invalid", reason: problem }),
          }),
        }),
        Effect.provide(services),
      );
    });
  }),
);

const layerIntelligence = Layer.effect(
  IntelligencePlugins.AtStartup,
  Effect.gen(function* () {
    if ((yield* HostProcess.Environment).T3CODE_FEATURE_PLUGINS !== undefined) return {};
    const root = yield* featureInstallationRoot((yield* ServerConfig.ServerConfig).stateDir);
    return yield* IntelligencePlugins.read(root).pipe(
      Effect.catch(({ problem }) =>
        // An unreadable selection must not silently restart as if none were chosen.
        Effect.logWarning(problem).pipe(Effect.as(IntelligencePlugins.unavailableChoices)),
      ),
    );
  }),
);

export const layerInstalled = layerCompanions.pipe(
  Layer.provideMerge(layerInstalledSelection),
  Layer.merge(layerIntelligence),
);

const makeSelectionCheck = Effect.fn("FeatureRuntime.makeSelectionCheck")(function* (
  installation: FeatureInstallation,
) {
  const { stateDir, featureActivation } = yield* ServerConfig.ServerConfig;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const readPin = readFeaturePin(stateDir).pipe(
    Effect.orElseSucceed(() => "unreadable" as const),
    Effect.provide(files),
  );
  const started = featureActivation ?? (yield* readPin);
  const entriesOf = (pin: typeof started) =>
    typeof pin === "string"
      ? []
      : (pin.format === 2 && pin.entries !== undefined ? pin.entries : [pin]).map((entry) =>
          canonicalizeJson(entry),
        );
  // Each saved entry holds one plugin, in selection order.
  const saved = entriesOf(started);
  const entryOf = new Map(
    installation.selection.plugins.map(({ release }, index) => [release.pluginId, saved[index]]),
  );
  return Effect.fn("FeatureRuntime.selectionIsCurrent")(function* (pluginId: string) {
    const pin = yield* readPin;
    const entry = entryOf.get(pluginId);
    // Packaged defaults apply only while nothing is saved.
    return entry === undefined ? pin === started : entriesOf(pin).includes(entry);
  });
});

/** Built below the providers, which start before any plugin does. */
export const layerAgentCommands = Layer.effect(
  AgentCommands.AgentCommands,
  Effect.gen(function* () {
    const configured = (yield* HostProcess.Environment).T3CODE_FEATURE_PLUGINS?.trim();
    const installation = yield* InstalledFeatures;
    const none = { plugins: [] };
    const { plugins }: Pick<FeaturePluginSelection, "plugins"> = configured
      ? yield* decodeSelectionJson(configured).pipe(
          Effect.map(decodeFeaturePluginSelection),
          Effect.orElseSucceed(() => none),
        )
      : installation
        ? projectServerFeatures(installation.selection)
        : none;
    return yield* AgentCommands.make({
      stateDir: (yield* ServerConfig.ServerConfig).stateDir,
      selected: plugins.some(
        ({ enabled, release }) => enabled && release.agentCommands !== undefined,
      ),
    });
  }),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const configured = environment.T3CODE_FEATURE_PLUGINS?.trim();
    const installation = yield* InstalledFeatures;
    const installedSelection = installation && projectServerFeatures(installation.selection);
    const selection = configured
      ? yield* decodeSelectionJson(configured).pipe(
          Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })),
        )
      : installation?.nodeFiles.size && installedSelection
        ? yield* serveInstalledNode({
            selection: installedSelection,
            nodeFiles: installation.nodeFiles,
          }).pipe(Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })))
        : installedSelection;
    const providerCatalog = yield* ProviderDriverCatalog.ProviderDriverCatalog;
    const selectionIsCurrent =
      configured || !installation ? undefined : yield* makeSelectionCheck(installation);
    return layerFromSelection(
      selection ?? { format: 1, plugins: [] },
      loadRemote,
      providerCatalog.providerPlugins ?? [],
    ).pipe(
      Layer.provide(FeatureStateStore.layer),
      Layer.provide(FeatureTaskResources.layer),
      selectionIsCurrent
        ? Layer.provide(Layer.succeed(FeatureSelectionCheck, selectionIsCurrent))
        : (self) => self,
      Layer.provide(
        Layer.succeed(
          FeatureResourceRoots,
          configured
            ? new Map<string, string>()
            : (installation?.resourceRoots ?? new Map<string, string>()),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          CodeUnavailableFeatures,
          new Set(configured ? [] : installation?.unavailable.map(({ pluginId }) => pluginId)),
        ),
      ),
    );
  }),
);

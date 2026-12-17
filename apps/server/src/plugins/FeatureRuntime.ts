import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  PluginCommandError,
  PluginCommandInput,
  type PluginCommandResult,
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PluginOperationError,
  PluginPreviewError,
  PluginPreviewHandle,
  PluginPreviewObservation,
  PluginOperationInput,
  PluginOperationJson,
  PluginSubscriptionError,
  PluginSubscriptionInput,
  type PluginSubscriptionDeclaration,
  type PluginSubscriptionFrame,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type PluginOperationResult,
  type PluginOperationScope,
  type ServerFeaturePlugin,
  type ThreadId,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import { FeatureEvidence, FeatureEvidenceError } from "@t3tools/plugin-api/feature-evidence";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import {
  FeaturePreviews as PublicFeaturePreviews,
  type FeaturePreviewGeometry,
} from "@t3tools/plugin-api/feature-preview";
import * as FeaturePreviews from "./FeaturePreviews.ts";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import {
  FEATURE_PLUGIN_API_VERSION,
  decodeFeaturePluginSelection,
  featureOperationCatalog,
  validateFeatureReleaseCompatibility,
  type FeaturePluginRelease,
  type FeatureToolDeclaration,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureDomainReadError,
  FeatureInvocation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
  type FeatureOperationHandler,
  type ServerFeaturePlugin as FeatureDefinition,
} from "@t3tools/plugin-api/feature-server";
import { FeatureProviders } from "../textGeneration/FeatureProviders.ts";
import { IssueService } from "../issue/IssueService.ts";
import { readOpenIssues } from "./FeatureOpenIssues.ts";
import {
  FeatureServiceError,
  FeatureServices,
  FeatureServiceInvocation,
} from "@t3tools/plugin-api/feature-services";
import { FeatureState, type FeatureStateSnapshot } from "@t3tools/plugin-api/feature-state";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import * as FeatureProjectStorageStore from "./FeatureProjectStorageStore.ts";
import * as FeatureProjectWorkers from "./FeatureProjectWorkers.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderDriverCatalog from "../provider/ProviderDriverCatalog.ts";
import { loadNodePluginArtifact, validateNodePluginArtifact } from "./nodeArtifact.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as FinalizationContributions from "./FinalizationContributions.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import * as FeatureSubscriptions from "./FeatureSubscriptions.ts";
import * as FeatureResources from "./FeatureResources.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";
import * as ThreadPolicyContinuationStore from "./ThreadPolicyContinuationStore.ts";
import { toolName } from "./featureToolNames.ts";
import { freezeDecodedInput, freezeSnapshot, stableId } from "./DomainPlanner.ts";
import { bindFeatureServices, type ActivatedFeatureService } from "./FeatureServiceBindings.ts";
import { sameProjectFolders } from "../workspace/WorkspaceFolders.ts";
import { FeatureCheckoutRead } from "../mcp/McpInvocationContext.ts";

export const FEATURE_PLUGIN_STARTUP_TIMEOUT_MS = 10_000;
const MAX_DESCENDANT_DEPTH = 16;

export interface FeaturePrincipal {
  readonly sessionId: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export interface FeatureToolBinding extends FeaturePluginIdentity {
  readonly name: string;
  readonly generation: string;
  readonly declaration: FeatureToolDeclaration;
  readonly version: string;
  readonly input: Schema.Codec<unknown, unknown>;
  readonly output: Schema.Codec<unknown, unknown>;
  readonly isCurrent: () => boolean;
}

type FeaturePeerAccess =
  | { readonly mode: "incoming" }
  | {
      readonly mode: "outgoing";
      readonly projectId: PluginOperationScope["projectId"];
      readonly reads: Required<Pick<FeatureInvocation["Service"], "listPeers" | "readPeer">>;
    };

interface FeatureToolInput {
  readonly requireProjectRoot?: boolean;
  readonly peer?: FeaturePeerAccess;
  readonly projectId?: PluginOperationScope["projectId"];
  readonly name: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly input: unknown;
}

interface FeatureCommandToolInput extends Omit<FeatureToolInput, "peer" | "projectId"> {
  readonly commandId: CommandId;
  readonly expectedRevision?: number;
}

interface FeatureToolResult extends PluginOperationResult {
  readonly image?: {
    readonly bytes: Uint8Array;
    readonly mimeType: "image/png" | "image/jpeg";
    readonly geometry?: typeof FeaturePreviewGeometry.Type;
  };
}

const decodePreviewToolResult = Schema.decodeUnknownEffect(
  Schema.Struct({ handle: PluginPreviewHandle, observation: PluginPreviewObservation }),
);

export class FeaturePluginSelectionError extends Schema.TaggedError<FeaturePluginSelectionError>()(
  "FeaturePluginSelectionError",
  { cause: Schema.Defect() },
) {}

class FeatureActivationError extends Schema.TaggedError<FeatureActivationError>()(
  "FeatureActivationError",
  { cause: Schema.Defect() },
) {}

class FeatureHandlerError extends Schema.TaggedError<FeatureHandlerError>()("FeatureHandlerError", {
  cause: Schema.Defect(),
}) {}

export class FeatureRuntime extends Context.Service<
  FeatureRuntime,
  {
    readonly catalog: ReadonlyArray<ServerFeaturePlugin>;
    /** The thread policy a distribution's manifest declares for `"distribution"` defaults. */
    readonly distributionThreadPolicyDefault: ThreadPolicySelection | undefined;
    readonly tools: ReadonlyArray<FeatureToolBinding>;
    readonly subscribe: (
      input: PluginSubscriptionInput,
      principal: FeaturePrincipal,
    ) => Stream.Stream<PluginSubscriptionFrame, PluginSubscriptionError>;
    readonly invoke: (
      input: PluginOperationInput,
      principal: FeaturePrincipal,
    ) => Effect.Effect<PluginOperationResult, PluginOperationError>;
    readonly invokeTool: (
      input: FeatureToolInput,
      principal: FeaturePrincipal,
    ) => Effect.Effect<FeatureToolResult, PluginOperationError>;
    readonly invokeCommandTool: (
      input: FeatureCommandToolInput,
      principal: FeaturePrincipal,
    ) => Effect.Effect<PluginCommandResult, PluginCommandError, DomainCommit.DomainCommit>;
  }
>()("t3/plugins/FeatureRuntime") {}

const unavailable = ({ requestId }: { readonly requestId: string }) =>
  Effect.fail(new PluginOperationError({ requestId, code: "unavailable", retryable: false }));

export const layerEmpty = Layer.succeed(FeatureRuntime, {
  distributionThreadPolicyDefault: undefined,
  catalog: [],
  tools: [],
  invoke: unavailable,
  invokeTool: unavailable,
  invokeCommandTool: Effect.fn("FeatureRuntime.invokeCommandTool")(
    ({ requestId, commandId }: FeatureCommandToolInput) =>
      Effect.fail(
        new PluginCommandError({ requestId, commandId, code: "unavailable", retryable: false }),
      ),
  ),
  subscribe: ({ requestId }) =>
    Stream.fail(new PluginSubscriptionError({ requestId, code: "unavailable", retryable: false })),
});

export type FeatureRemoteLoader = (release: FeaturePluginRelease) => Promise<unknown>;

const loadRemote: FeatureRemoteLoader = async (release) => {
  const { featureNodeShares } = await import("./featureShares.ts");
  return loadNodePluginArtifact(
    { pluginId: release.pluginId, releaseId: release.releaseId, artifact: release.artifacts.node },
    featureNodeShares,
  );
};

const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const decodeRequest = Schema.decodeUnknownEffect(PluginOperationInput);
const decodeCommandRequest = Schema.decodeUnknownEffect(PluginCommandInput);
const isRequestId = Schema.is(PluginOperationInput.fields.requestId);
const isCommandId = Schema.is(CommandId);
const decodeSelectionJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isPluginOperationError = Schema.is(PluginOperationError);
const isFeatureDomainReadError = Schema.is(FeatureDomainReadError);
const isPluginPreviewError = Schema.is(PluginPreviewError);
const isFeatureEvidenceError = Schema.is(FeatureEvidenceError);
const decodeSubscription = Schema.decodeUnknownEffect(PluginSubscriptionInput);
const isSubscriptionError = Schema.is(PluginSubscriptionError);

function compileOperation(handler: FeatureOperationHandler) {
  return {
    version: handler.definition.version,
    scope: handler.definition.scope,
    input: handler.definition.input,
    output: handler.definition.output,
    handle: handler.handle,
    decode: Schema.decodeUnknownEffect(handler.definition.input),
    encode: Schema.encodeEffect(handler.definition.output),
    encodeError: Schema.encodeEffect(handler.definition.error),
  };
}

interface Activation {
  readonly hasGenerationTasks: boolean;
  readonly openIssues: boolean;
  readonly queryWorker: FeatureProjectWorkers.QueryWorker | undefined;
  readonly releaseId: string;
  readonly generation: string;
  readonly scope: Scope.Closeable;
  readonly operations: ReadonlyMap<string, ReturnType<typeof compileOperation>>;
  readonly projectStorage: FeatureProjectStorageStore.ProjectStorageBinding;
  readonly subscriptions: ReadonlyMap<string, PluginSubscriptionDeclaration>;
  readonly closed: Deferred.Deferred<void>;
  readonly services: ReadonlyMap<string, ActivatedFeatureService>;
  readonly evidence: (
    scope: PluginOperationScope,
    isCurrent: Effect.Effect<boolean>,
  ) => FeatureEvidence["Service"];
}

interface DomainServices {
  readonly registry: DomainRegistry.DomainRegistry["Service"];
  readonly tasks: TaskRegistry.TaskRegistry["Service"];
  readonly store: DomainStore.DomainStore["Service"];
  readonly finalizations?: FinalizationContributions.FinalizationContributions["Service"];
  readonly subscriptions?: FeatureSubscriptions.FeatureSubscriptions["Service"];
  readonly resources?: FeatureResources.FeatureResources["Service"];
  readonly contexts?: ContextRegistry.ContextRegistry["Service"];
  readonly contextDeliveries?: ContextDeliveryStore.ContextDeliveryStore["Service"];
  readonly threadPolicies?: ThreadPolicyRegistry.ThreadPolicyRegistry["Service"];
  readonly continuations?: ThreadPolicyContinuationStore.ThreadPolicyContinuationStore["Service"];
}

const make = Effect.fn("FeatureRuntime.make")(function* (
  input: unknown,
  remoteLoader: FeatureRemoteLoader,
  providerPlugins: ReadonlyArray<FeaturePluginIdentity>,
  domainServices?: DomainServices,
) {
  const selected = yield* Effect.try({
    try: () => decodeFeaturePluginSelection(input),
    catch: (cause) => new FeaturePluginSelectionError({ cause }),
  });
  if (domainServices !== undefined)
    yield* domainServices.registry.claimSelection.pipe(
      Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })),
    );
  if (domainServices?.contexts !== undefined) yield* domainServices.contexts.configure(selected);
  if (domainServices?.threadPolicies !== undefined)
    yield* domainServices.threadPolicies
      .configure(selected)
      .pipe(Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })));
  if (domainServices?.finalizations !== undefined) {
    yield* domainServices.finalizations
      .reconcile(selected)
      .pipe(Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })));
  }
  const previews = Option.getOrUndefined(
    yield* Effect.serviceOption(FeaturePreviews.FeaturePreviews),
  );
  const providers = Option.getOrUndefined(yield* Effect.serviceOption(FeatureProviders));
  const issueService = Option.getOrUndefined(yield* Effect.serviceOption(IssueService));
  const evidenceHost = Option.getOrUndefined(
    yield* Effect.serviceOption(FeatureEvidenceHost.FeatureEvidenceHost),
  );
  const stateStore = yield* FeatureStateStore.FeatureStateStore;
  const projectStorageStore = Option.getOrUndefined(
    yield* Effect.serviceOption(FeatureProjectStorageStore.FeatureProjectStorageStore),
  );
  const projectWorkers = Option.getOrUndefined(
    yield* Effect.serviceOption(FeatureProjectWorkers.FeatureProjectWorkers),
  );
  yield* stateStore.reserve(selected);
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const parentScope = yield* Effect.scope;
  const environmentId = yield* identity.getEnvironmentId;
  const activations = new Map<string, Activation>();
  const catalog: ServerFeaturePlugin[] = [];
  const tools: FeatureToolBinding[] = [];
  const providerIdentities = providerPlugins.map(({ pluginId, releaseId, hostApiVersion }) =>
    Object.freeze({ pluginId, releaseId, hostApiVersion }),
  );
  let ready = false;
  const readySignal = yield* Deferred.make<void>();
  const activationScope = yield* Scope.fork(parentScope, "sequential");
  const isClosed = () =>
    parentScope.state._tag === "Closed" || activationScope.state._tag === "Closed";

  const definitions = new Map<string, FeatureDefinition>();
  for (const { enabled, release } of selected.plugins) {
    if (!enabled || isClosed()) continue;
    const providerConflict = providerIdentities.some(
      (provider) =>
        provider.pluginId === release.pluginId &&
        (provider.releaseId !== release.releaseId ||
          provider.hostApiVersion !== release.hostApiVersion),
    );
    if (providerConflict) {
      yield* Effect.logWarning("Feature release conflicts with its provider selection", {
        pluginId: release.pluginId,
      });
      continue;
    }
    const loaded = yield* Effect.exit(
      Effect.gen(function* () {
        if (release.state !== undefined) {
          const retained = yield* stateStore.inspect(release.state.namespace);
          if (retained !== null && release.state.schemaVersion < retained.minimumReaderVersion)
            return yield* new FeatureActivationError({
              cause: "The selected code is below the persisted reader compatibility floor.",
            });
        }
        const installedRelease = yield* ArtifactStore.resolveNodeEntry(release).pipe(
          Effect.mapError((cause) => new FeatureActivationError({ cause })),
        );
        yield* Effect.try({
          try: () => {
            validateFeatureReleaseCompatibility(release, {
              hostApiVersion: FEATURE_PLUGIN_API_VERSION,
              effectVersion: effectPackageJson.version,
            });
            validateNodePluginArtifact(installedRelease.artifacts.node);
          },
          catch: (cause) => new FeatureActivationError({ cause }),
        });
        const module = yield* Effect.tryPromise({
          try: () => remoteLoader(installedRelease),
          catch: (cause) => new FeatureActivationError({ cause }),
        });
        return yield* Effect.try({
          try: () => validateServerFeaturePluginIdentity(module, release),
          catch: (cause) => new FeatureActivationError({ cause }),
        });
      }).pipe(Effect.timeout(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS)),
    );
    if (Exit.isSuccess(loaded) && !isClosed()) definitions.set(release.pluginId, loaded.value);
    else if (Exit.isFailure(loaded) && Cause.hasInterrupts(loaded.cause))
      return yield* Effect.failCause(loaded.cause);
  }
  const dependencyPlan = planFeatureDependencies(
    selected.plugins.map(({ release }) => release),
    new Set(definitions.keys()),
  );
  const planned = new Map(dependencyPlan.plugins.map((entry) => [entry.pluginId, entry]));
  const selectionById = new Map(selected.plugins.map((entry) => [entry.release.pluginId, entry]));
  const activationOrder = [
    ...dependencyPlan.order.map((pluginId) => selectionById.get(pluginId)!),
    ...selected.plugins.filter(
      ({ release }) => planned.get(release.pluginId)?.unavailable !== undefined,
    ),
  ];

  for (const { enabled, release } of activationOrder) {
    const advertised = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      ...featureOperationCatalog(release.operations),
      ...(release.threadKinds === undefined
        ? {}
        : {
            threadKinds: Object.freeze(
              release.threadKinds.map((kind) =>
                Object.freeze({
                  ...kind,
                  routing: Object.freeze({ ...kind.routing }),
                  continuation: Object.freeze({ ...kind.continuation }),
                }),
              ),
            ),
          }),
      ...(release.subscriptions === undefined
        ? {}
        : {
            subscriptions: Object.freeze(
              release.subscriptions.map((subscription) => Object.freeze({ ...subscription })),
            ),
          }),
      ...(release.domains === undefined
        ? {}
        : {
            domains: Object.freeze(
              release.domains.map((domain) =>
                Object.freeze({
                  localId: domain.localId,
                  stateVersion: domain.stateVersion,
                  commands: Object.freeze(
                    domain.commands.map((command) => Object.freeze({ ...command })),
                  ),
                }),
              ),
            ),
          }),
    };
    const plan = planned.get(release.pluginId)!;
    const missingRequired = plan.services.some(
      ({ required, provider }) =>
        required && (provider === undefined || !activations.has(provider.pluginId)),
    );
    if (!enabled || plan.unavailable !== undefined || missingRequired) {
      catalog.push(Object.freeze({ ...advertised, available: false }));
      if (enabled) {
        yield* Effect.logWarning("Feature dependency plan is unavailable", {
          pluginId: release.pluginId,
          reason: plan.unavailable ?? "required-provider-activation-failed",
        });
      }
      continue;
    }
    const scope = yield* Scope.fork(activationScope, "sequential");
    let admitted = false;
    let live = true;
    const isAdmitted = () => admitted && live && !isClosed();
    const bindEvidence = (scope: PluginOperationScope, isCurrent: Effect.Effect<boolean>) =>
      release.evidence === undefined
        ? FeatureEvidenceHost.unavailableEvidence("undeclared")
        : (evidenceHost?.bind({
            scope,
            version: release.evidence.version,
            isCurrent: isCurrent.pipe(Effect.map((current) => current && isAdmitted())),
          }) ?? FeatureEvidenceHost.unavailableEvidence("unavailable"));
    const activationClosed = yield* Deferred.make<void>();
    const serviceBindings = bindFeatureServices({
      pluginId: release.pluginId,
      environmentId,
      bindings: plan.services,
      activations,
      isCurrent: () => ready && isAdmitted(),
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        live = false;
      }).pipe(Effect.andThen(Deferred.succeed(activationClosed, undefined))),
    );
    const candidate = Effect.gen(function* () {
      const plugin = definitions.get(release.pluginId)!;
      if (release.projectWorkers !== undefined && projectWorkers === undefined)
        return yield* new FeatureActivationError({
          cause: "Feature project workers are unavailable.",
        });
      if (
        (release.evidence !== undefined ||
          release.projectWorkers?.some((worker) => worker.evidence !== undefined)) &&
        evidenceHost === undefined
      )
        return yield* new FeatureActivationError({ cause: "Feature evidence is unavailable." });
      if (release.projectStorage !== undefined && projectStorageStore === undefined)
        return yield* new FeatureActivationError({
          cause: "Feature project collections are unavailable.",
        });
      const projectStorage =
        projectStorageStore?.bind({
          pluginId: release.pluginId,
          environmentId,
          collections: plugin.projectStorage ?? [],
          isCurrent: () => ready && isAdmitted(),
        }) ?? FeatureProjectStorageStore.unavailableProjectStorage;
      if (release.previews !== undefined && previews === undefined)
        return yield* new FeatureActivationError({ cause: "Feature previews are unavailable." });
      if (plugin.domains !== undefined && domainServices === undefined) {
        return yield* new FeatureActivationError({ cause: "Feature domains are unavailable." });
      }
      if (release.finalizations !== undefined && domainServices?.finalizations === undefined) {
        return yield* new FeatureActivationError({
          cause: "Feature finalizations are unavailable.",
        });
      }
      if (release.subscriptions !== undefined && domainServices?.subscriptions === undefined) {
        return yield* new FeatureActivationError({
          cause: "Feature subscriptions are unavailable.",
        });
      }
      if (release.resources !== undefined && domainServices?.resources === undefined) {
        return yield* new FeatureActivationError({ cause: "Feature resources are unavailable." });
      }
      if (release.contexts !== undefined && domainServices?.contexts === undefined)
        return yield* new FeatureActivationError({ cause: "Feature context is unavailable." });
      if (release.threadKinds !== undefined && domainServices?.threadPolicies === undefined)
        return yield* new FeatureActivationError({
          cause: "Feature thread policies are unavailable.",
        });
      if (
        release.threadKinds?.some((kind) => kind.continuation.type === "plugin") &&
        domainServices?.continuations === undefined
      )
        return yield* new FeatureActivationError({
          cause: "Feature thread continuation is unavailable.",
        });
      const resources =
        release.resources === undefined
          ? undefined
          : yield* domainServices!
              .resources!.bind(release, () => ready && isAdmitted())
              .pipe(Effect.mapError((cause) => new FeatureActivationError({ cause })));
      if (isClosed()) return yield* new FeatureActivationError({ cause: "Feature host closed." });
      const state =
        plugin.state === undefined
          ? {
              get snapshot(): FeatureStateSnapshot {
                throw new Error("A stateless feature has no state capability.");
              },
            }
          : { snapshot: yield* stateStore.prepare(release, plugin.state) };
      if (isClosed()) return yield* new FeatureActivationError({ cause: "Feature host closed." });
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A remote failure is unknown until the host wraps it at this boundary.
      const handlers = yield* plugin.activate.pipe(
        Effect.provideService(FeatureState, state),
        Effect.provideService(FeatureProjectStorage, projectStorage.reader),
        Effect.provideService(FeatureServices, serviceBindings),
        Scope.provide(scope),
        Effect.mapError((cause) => new FeatureActivationError({ cause })),
      );
      const operations = yield* Effect.try({
        try: () =>
          new Map(
            validateFeatureOperationHandlers(handlers, release).map((handler) => [
              handler.definition.localId,
              compileOperation(handler),
            ]),
          ),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      const services = new Map<string, ActivatedFeatureService>();
      for (const implementation of plugin.providedServices ?? []) {
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A remote acquisition failure is wrapped at the activation boundary.
        const handle = yield* implementation.acquire.pipe(
          Effect.provideService(FeatureState, state),
          Effect.provideService(FeatureProjectStorageWriter, projectStorage.writer),
          Effect.provideService(FeatureProjectStorage, projectStorage.reader),
          Effect.provideService(FeatureServices, serviceBindings),
          Scope.provide(scope),
          Effect.mapError((cause) => new FeatureActivationError({ cause })),
        );
        if (typeof handle !== "function")
          return yield* new FeatureActivationError({
            cause: "A provided service did not return a handler.",
          });
        services.set(
          implementation.localId,
          Object.freeze({ definition: implementation.definition, handle }),
        );
      }
      const toolCodecs = yield* Effect.try({
        try: () => {
          const names = new Set(tools.map(({ name }) => name));
          const codecs = new Map<
            string,
            Pick<FeatureToolBinding, "input" | "output" | "version">
          >();
          for (const tool of release.tools ?? []) {
            const name = toolName(release.pluginId, tool.localId);
            if (names.has(name)) throw new Error("A feature tool name is already registered.");
            names.add(name);
            const definition =
              tool.access === "read"
                ? operations.get(tool.operationId)
                : plugin.domains
                    ?.find((domain) => domain.declaration.localId === tool.domainId)
                    ?.commands.find(
                      (command) =>
                        command.localId === tool.commandId &&
                        command.version === tool.commandVersion,
                    );
            if (definition === undefined) throw new Error("A feature tool has no implementation.");
            Schema.toJsonSchemaDocument(Schema.toEncoded(definition.input));
            Schema.toJsonSchemaDocument(Schema.toEncoded(definition.output));
            codecs.set(tool.localId, {
              version: definition.version,
              input: definition.input,
              output: definition.output,
            });
          }
          return codecs;
        },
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
            isCurrent: () => admitted && live && !isClosed(),
          })
          .pipe(Scope.provide(scope));
      }
      for (const implementation of plugin.threadKinds ?? []) {
        yield* domainServices!
          .threadPolicies!.register({
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            generation,
            implementation,
            isCurrent: isAdmitted,
          })
          .pipe(Scope.provide(scope));
      }
      let queryWorker: FeatureProjectWorkers.QueryWorker | undefined;
      if (domainServices !== undefined) {
        for (const domain of plugin.domains ?? []) {
          const registration = yield* domainServices.registry
            .register({
              pluginId: release.pluginId,
              releaseId: release.releaseId,
              generation,
              domain,
              ...(resources === undefined ? {} : { resources }),
              projectStorage,
              getQueryWorker: () => queryWorker,
              isAdmitted,
            })
            .pipe(Scope.provide(scope));
          yield* domainServices.tasks
            .register(
              { ...registration, isCurrent: () => ready && registration.isCurrent() },
              serviceBindings,
              bindEvidence,
              projectStorage,
            )
            .pipe(Scope.provide(scope));
        }
      }
      if (isClosed()) return yield* new FeatureActivationError({ cause: "Feature host closed." });
      if (domainServices?.finalizations !== undefined) {
        yield* domainServices.finalizations
          .install(release, () => !isClosed())
          .pipe(Effect.mapError((cause) => new FeatureActivationError({ cause })));
      }
      for (const implementation of plugin.contexts ?? []) {
        yield* domainServices!
          .contexts!.register({
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            generation,
            declaration: implementation.declaration,
            projectStorage: projectStorage.reader,
            services: serviceBindings,
            implementation,
            isCurrent: isAdmitted,
            evidence: bindEvidence,
            evidenceVersion: release.evidence?.version ?? "1",
            invocation: (request) => ({
              scope: request.scope,
              readNativeSession: Effect.gen(function* () {
                if (
                  !admitted ||
                  !live ||
                  isClosed() ||
                  domainServices?.contextDeliveries === undefined
                )
                  return yield* new FeatureDomainReadError({ reason: "unavailable" });
                const session = yield* domainServices.contextDeliveries
                  .readNativeSession(request)
                  .pipe(
                    Effect.tapError((error) =>
                      Effect.logWarning("Context delivery read failed", { reason: error.reason }),
                    ),
                    Effect.mapError(() => new FeatureDomainReadError({ reason: "internal" })),
                  );
                if (!admitted || !live || isClosed())
                  return yield* new FeatureDomainReadError({ reason: "unavailable" });
                return session;
              }),
              readDeliveries: Effect.gen(function* () {
                if (
                  !admitted ||
                  !live ||
                  isClosed() ||
                  domainServices?.contextDeliveries === undefined
                )
                  return yield* new FeatureDomainReadError({ reason: "unavailable" });
                const page = yield* domainServices.contextDeliveries
                  .query(request.scope, release.pluginId, { limit: 100 })
                  .pipe(
                    Effect.tapError((error) =>
                      Effect.logDebug("FeatureRuntime internal", {
                        errorType: error instanceof Error ? error.name : typeof error,
                      }),
                    ),
                    Effect.mapError(() => new FeatureDomainReadError({ reason: "internal" })),
                  );
                if (!admitted || !live || isClosed())
                  return yield* new FeatureDomainReadError({ reason: "unavailable" });
                return Object.freeze(page.items.map((item) => Object.freeze(item.receipt)));
              }),
              queryDeliveries: Effect.fn("FeatureContextInvocation.queryDeliveries")(
                function* (query) {
                  if (
                    !admitted ||
                    !live ||
                    isClosed() ||
                    domainServices?.contextDeliveries === undefined
                  )
                    return yield* new FeatureDomainReadError({ reason: "unavailable" });
                  const page = yield* domainServices.contextDeliveries
                    .query(request.scope, release.pluginId, query)
                    .pipe(
                      Effect.tapError((error) =>
                        Effect.logDebug("FeatureRuntime internal", {
                          errorType: error instanceof Error ? error.name : typeof error,
                        }),
                      ),
                      Effect.mapError(() => new FeatureDomainReadError({ reason: "internal" })),
                    );
                  if (!admitted || !live || isClosed())
                    return yield* new FeatureDomainReadError({ reason: "unavailable" });
                  return page;
                },
              ),
              readDeliveryObservations: Effect.fn(
                "FeatureContextInvocation.readDeliveryObservations",
              )(function* (query) {
                if (
                  !admitted ||
                  !live ||
                  isClosed() ||
                  domainServices?.contextDeliveries === undefined
                )
                  return yield* new FeatureDomainReadError({ reason: "unavailable" });
                const page = yield* domainServices.contextDeliveries
                  .observations(request.scope, release.pluginId, query)
                  .pipe(
                    Effect.tapError((error) =>
                      Effect.logDebug("FeatureRuntime internal", {
                        errorType: error instanceof Error ? error.name : typeof error,
                      }),
                    ),
                    Effect.mapError(() => new FeatureDomainReadError({ reason: "internal" })),
                  );
                if (!admitted || !live || isClosed())
                  return yield* new FeatureDomainReadError({ reason: "unavailable" });
                return page;
              }),
              readDomainSnapshot: Effect.fn("FeatureContextInvocation.readDomainSnapshot")(
                function* (domainId) {
                  const registration = domainServices!.registry.get(release.pluginId, domainId);
                  if (
                    registration === undefined ||
                    registration.generation !== generation ||
                    !admitted ||
                    !live ||
                    isClosed()
                  )
                    return yield* new FeatureDomainReadError({ reason: "unavailable" });
                  yield* domainServices!.store
                    .prepare(
                      { pluginId: release.pluginId, domainId, scope: request.scope },
                      registration.domain,
                      () => admitted && live && !isClosed() && registration.isCurrent(),
                    )
                    .pipe(
                      Effect.mapError(
                        (error) =>
                          new FeatureDomainReadError({
                            reason: error.reason === "incompatible" ? "incompatible" : "internal",
                          }),
                      ),
                    );
                  const snapshot = yield* domainServices!.store
                    .snapshot(
                      {
                        pluginId: release.pluginId,
                        domainId,
                        scope: request.scope,
                      },
                      registration.domain,
                    )
                    .pipe(
                      Effect.mapError(
                        (error) =>
                          new FeatureDomainReadError({
                            reason: error.reason === "incompatible" ? "incompatible" : "internal",
                          }),
                      ),
                    );
                  if (!registration.isCurrent() || !live || isClosed())
                    return yield* new FeatureDomainReadError({ reason: "unavailable" });
                  return freezeSnapshot(snapshot);
                },
              ),
            }),
          })
          .pipe(Scope.provide(scope));
      }
      if (isClosed()) return yield* new FeatureActivationError({ cause: "Feature host closed." });
      if (domainServices?.continuations !== undefined) {
        yield* domainServices.continuations
          .install(release, () => !isClosed())
          .pipe(Effect.mapError((cause) => new FeatureActivationError({ cause })));
      }
      if (plugin.projectWorkers !== undefined) {
        queryWorker = yield* projectWorkers!
          .register({
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            workers: plugin.projectWorkers,
            projectStorage,
            services: serviceBindings,
            state,
            isCurrent: () => ready && isAdmitted(),
            awaitReady: Deferred.await(readySignal),
            ...(evidenceHost === undefined ? {} : { evidence: evidenceHost }),
          })
          .pipe(
            Scope.provide(scope),
            Effect.mapError((cause) => new FeatureActivationError({ cause })),
          );
      }
      return {
        releaseId: release.releaseId,
        generation,
        scope,
        operations,
        toolCodecs,
        subscriptions: new Map(
          (release.subscriptions ?? []).map((entry) => [entry.localId, entry]),
        ),
        closed: activationClosed,
        services,
        evidence: bindEvidence,
        hasGenerationTasks:
          release.domains?.some((domain) =>
            domain.tasks.some((task) => task.resourceClass === "generation"),
          ) ?? false,
        openIssues: release.evidence?.openIssues === true && release.evidence.version === "3",
        queryWorker,
        projectStorage,
      };
    }).pipe(Effect.timeout(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS));
    const result = yield* Effect.exit(candidate);
    if (isClosed()) {
      yield* Scope.close(scope, result);
      catalog.push(Object.freeze({ ...advertised, available: false }));
      continue;
    }
    if (Exit.isSuccess(result)) {
      admitted = true;
      activations.set(release.pluginId, result.value);
      catalog.push(
        Object.freeze({ ...advertised, available: true, generation: result.value.generation }),
      );
      for (const declaration of release.tools ?? []) {
        const codecs = result.value.toolCodecs.get(declaration.localId)!;
        tools.push(
          Object.freeze({
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            generation: result.value.generation,
            name: toolName(release.pluginId, declaration.localId),
            declaration: Object.freeze({ ...declaration }),
            ...codecs,
            isCurrent: () =>
              ready && !isClosed() && activations.get(release.pluginId) === result.value,
          }),
        );
      }
    } else {
      // Finalizers run uninterruptibly, so a wedged plugin cleanup is detached rather than awaited.
      const cleanup = yield* Scope.close(scope, result).pipe(
        Effect.exit,
        Effect.forkDetach({ startImmediately: true }),
      );
      const cleanupExit = yield* Fiber.join(cleanup).pipe(
        Effect.timeoutOption(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS),
      );
      if (Option.isNone(cleanupExit)) {
        yield* Effect.logWarning("Feature activation cleanup timed out", {
          pluginId: release.pluginId,
        });
      } else if (Exit.isFailure(cleanupExit.value)) {
        yield* Effect.logWarning("Feature activation cleanup failed", {
          pluginId: release.pluginId,
        });
      }
      if (Cause.hasInterrupts(result.cause)) return yield* Effect.failCause(result.cause);
      catalog.push(Object.freeze({ ...advertised, available: false }));
      yield* Effect.logWarning("Feature plugin is unavailable", { pluginId: release.pluginId });
    }
  }

  if (domainServices?.contexts !== undefined) yield* domainServices.contexts.finish;
  if (domainServices?.threadPolicies !== undefined) yield* domainServices.threadPolicies.finish;
  ready = !isClosed();
  yield* Deferred.succeed(readySignal, undefined);
  if (ready && activations.size > 0 && domainServices !== undefined)
    yield* domainServices.tasks.notifyAvailable;
  if (ready && activations.size > 0 && domainServices?.continuations !== undefined)
    yield* domainServices.continuations.notifyAvailable;

  const isDescendant = Effect.fn("FeatureRuntime.isDescendant")(function* (
    caller: OrchestrationV2AppThread,
    target: OrchestrationV2AppThread,
  ) {
    if (target.id === caller.id || caller.archivedAt !== null) return false;
    const seen = new Set<ThreadId>();
    let node = target;
    // Check through the declared root so a cycle through the caller cannot confer access.
    while (true) {
      const { relationshipToParent, rootThreadId, sideChat } = node.lineage;
      const parentThreadId: ThreadId | null = node.lineage.parentThreadId;
      if (
        seen.has(node.id) ||
        node.projectId !== caller.projectId ||
        node.deletedAt !== null ||
        node.archivedAt !== null ||
        rootThreadId !== caller.lineage.rootThreadId ||
        (node.id === caller.id &&
          (node.createdAt.epochMilliseconds !== caller.createdAt.epochMilliseconds ||
            node.worktreePath !== caller.worktreePath))
      )
        return false;
      seen.add(node.id);
      if (node.id === rootThreadId)
        return parentThreadId === null && relationshipToParent === null && seen.has(caller.id);
      if (
        relationshipToParent !== "subagent" ||
        sideChat ||
        node.forkedFrom?.type === "run" ||
        parentThreadId === null ||
        seen.size > MAX_DESCENDANT_DEPTH
      )
        return false;
      const parent = yield* threads.findThread(parentThreadId);
      if (parent?.id !== parentThreadId) return false;
      node = parent;
    }
  });

  const invoke = Effect.fn("FeatureRuntime.invoke")(function* (
    input: PluginOperationInput,
    principal: FeaturePrincipal,
    {
      toolInput,
      descendantOf,
    }: {
      readonly toolInput?: FeatureToolInput;
      readonly descendantOf?: OrchestrationV2AppThread;
    } = {},
  ): Effect.fn.Return<PluginOperationResult, PluginOperationError> {
    const peer = toolInput?.peer;
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const failure = (code: PluginOperationError["code"], retryable = false) =>
      new PluginOperationError({ requestId, code, retryable });
    if (!principal.scopes.includes(AuthOrchestrationReadScope)) return yield* failure("forbidden");
    const request = yield* decodeRequest(input).pipe(
      Effect.mapError(() => failure("invalid-input")),
    );
    if (!ready || isClosed()) return yield* failure("unavailable");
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
    if (operation.scope !== (request.scope.type === "project" ? "project" : "thread"))
      return yield* failure("invalid-scope");
    const encodePluginError = (cause: unknown) =>
      operation.encodeError(cause).pipe(
        Effect.flatMap(decodeJson),
        Effect.mapError(() => failure("internal")),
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
    const mapHandlerError = (error: FeatureHandlerError) =>
      isFeatureDomainReadError(error.cause)
        ? Effect.fail(failure(error.cause.reason))
        : isFeatureEvidenceError(error.cause)
          ? Effect.fail(
              failure(
                error.cause.reason === "stale"
                  ? "cancelled"
                  : error.cause.reason === "undeclared"
                    ? "unavailable"
                    : error.cause.reason === "not-found"
                      ? "invalid-input"
                      : error.cause.reason,
              ),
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
            : encodePluginError(error.cause);

    const resolveScope = Effect.gen(function* () {
      const requestScope = request.scope;
      if (requestScope.environmentId !== environmentId) return yield* failure("invalid-scope");
      const project = yield* projects
        .get(requestScope.projectId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (Option.isNone(project)) return yield* failure("invalid-scope");
      const projectId = project.value.projectId;
      const thread =
        requestScope.type !== "project"
          ? yield* threads
              .findThread(requestScope.threadId)
              .pipe(Effect.mapError(() => failure("internal")))
          : null;
      if (
        requestScope.type !== "project" &&
        (thread === null || thread.deletedAt !== null || thread.projectId !== projectId)
      ) {
        return yield* failure("invalid-scope");
      }
      if (toolInput?.requireProjectRoot && thread?.worktreePath !== null)
        return yield* failure("invalid-scope");
      if (
        peer &&
        (!thread ||
          thread.id !== toolInput?.threadId ||
          thread.archivedAt !== null ||
          project.value.archivedAt !== null ||
          project.value.deletedAt !== null ||
          (peer.mode === "outgoing" && peer.projectId !== projectId))
      )
        return yield* failure("invalid-scope");
      if (
        descendantOf &&
        (requestScope.type === "project" ||
          !thread ||
          thread.id !== requestScope.threadId ||
          project.value.archivedAt !== null ||
          project.value.deletedAt !== null ||
          !(yield* isDescendant(descendantOf, thread).pipe(
            Effect.mapError(() => failure("internal")),
          )))
      )
        return yield* failure("invalid-scope");
      return { project, projectId, thread };
    });
    const execute = Effect.gen(function* () {
      const { project, projectId, thread } = yield* resolveScope;
      const checkoutRead =
        toolInput === undefined || peer?.mode === "incoming"
          ? undefined
          : Option.getOrUndefined(yield* Effect.serviceOption(FeatureCheckoutRead));
      const admitted = () =>
        !isClosed() &&
        activations.get(request.pluginId) === activation &&
        principal.scopes.includes(AuthOrchestrationReadScope);
      const decoded = yield* operation
        .decode(request.input)
        .pipe(Effect.mapError(() => failure("invalid-input")));
      if (descendantOf && !admitted()) return yield* failure("unavailable");
      const invocation = {
        principal: Object.freeze({ sessionId: principal.sessionId }),
        pluginId: request.pluginId,
        consumerPluginId: request.pluginId,
      };
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The admitted remote error is validated with its declared codec below.
      const handler = Effect.suspend(() => operation.handle(decoded)).pipe(
        Effect.mapError((cause) => new FeatureHandlerError({ cause })),
        Effect.provideService(FeatureProjectStorage, activation.projectStorage.reader),
        Effect.catchTags({ FeatureHandlerError: mapHandlerError }),
      );
      const runHandler = Effect.gen(function* () {
        let invocationLive = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            invocationLive = false;
          }),
        );
        const current = () => invocationLive && admitted();
        if (thread === null) {
          const query = activation.queryWorker;
          const unavailable = () => new FeatureServiceError({ reason: "unavailable" });
          const verifyRoot = Effect.gen(function* () {
            if (!current() || !principal.scopes.includes(AuthFilesystemReadScope))
              return yield* unavailable();
            const latest = yield* projects.get(projectId).pipe(Effect.mapError(unavailable));
            if (
              Option.isNone(latest) ||
              latest.value.archivedAt !== null ||
              latest.value.deletedAt !== null ||
              latest.value.createdAt !== project.value.createdAt ||
              latest.value.workspaceRoot !== project.value.workspaceRoot ||
              !current()
            )
              return yield* unavailable();
            return latest.value;
          });
          const readRepositories =
            evidenceHost &&
            Effect.fn("FeatureServiceInvocation.readRepositories")(function* (id?: string) {
              const before = yield* verifyRoot;
              const repositories = yield* evidenceHost.projectRepositories(before, id);
              const after = yield* verifyRoot;
              if (!sameProjectFolders(before.trackedFolders, after.trackedFolders))
                return yield* unavailable();
              return repositories;
            });
          // The erased registry also holds thread handlers. Build the complete project context here
          // so an undeclared service lookup fails even when the caller has that service in scope.
          return yield* handler.pipe(
            Effect.updateContext((ambient: Context.Context<Scope.Scope>) => {
              const allowed = Context.pick(Scope.Scope)(ambient).pipe(
                Context.add(FeatureServiceInvocation, {
                  ...invocation,
                  scope: Object.freeze({ type: "project", environmentId, projectId }),
                  ...(query &&
                    principal.scopes.includes(AuthFilesystemReadScope) && {
                      queryProjectRoot: Effect.fn("FeatureServiceInvocation.queryProjectRoot")(
                        function* (
                          workerId: string,
                          resourceId: string,
                          input: typeof PluginOperationJson.Type,
                        ) {
                          yield* verifyRoot;
                          const result = yield* query(
                            projectId,
                            null,
                            workerId,
                            resourceId,
                            input,
                          ).pipe(Effect.mapError(unavailable));
                          yield* verifyRoot;
                          return result;
                        },
                      ),
                      ...(readRepositories && {
                        readProjectRepositories: readRepositories().pipe(
                          Effect.map((repositories) =>
                            freezeDecodedInput(
                              repositories.map(({ id, name }) => ({
                                id,
                                name: /[/\\]/.test(name) ? "Repository" : name,
                              })),
                            ),
                          ),
                        ),
                        queryProjectRepository: Effect.fn(
                          "FeatureServiceInvocation.queryProjectRepository",
                        )(function* (
                          workerId: string,
                          resourceId: string,
                          input: typeof PluginOperationJson.Type,
                          repositoryId: string,
                        ) {
                          // Without an id the host lists every repository. That selects none.
                          if (typeof repositoryId !== "string") return yield* unavailable();
                          const [repository] = yield* readRepositories(repositoryId);
                          if (repository === undefined) return yield* unavailable();
                          const result = yield* query(
                            projectId,
                            null,
                            workerId,
                            resourceId,
                            input,
                            repository.root,
                          ).pipe(Effect.mapError(unavailable));
                          if ((yield* readRepositories(repositoryId)).length === 0)
                            return yield* unavailable();
                          return result;
                        }),
                      }),
                    }),
                  ...(activation.openIssues &&
                    issueService && {
                      readOpenIssues: readOpenIssues(projectId, projects, issueService, current),
                    }),
                }),
              );
              return Context.makeUnsafe<Effect.Services<typeof handler>>(allowed.mapUnsafe);
            }),
          );
        }
        const scope = Object.freeze({
          environmentId,
          projectId,
          threadId: thread.id,
        });
        const lifetime = yield* Effect.scope;
        const withinInvocation = Effect.fn("FeatureInvocation.withinInvocation")(function* <A>(
          read: Effect.Effect<A, FeatureDomainReadError>,
        ) {
          const invocation = yield* Effect.serviceOption(FeatureInvocation);
          const unavailable = new FeatureDomainReadError({ reason: "unavailable" });
          if (!invocationLive || Option.isNone(invocation) || invocation.value.scope !== scope)
            return yield* unavailable;
          const verify = resolveScope.pipe(
            Effect.mapError(() => unavailable),
            Effect.filterOrFail(
              (latest) =>
                current() &&
                latest.thread !== null &&
                latest.thread.archivedAt === null &&
                latest.thread.createdAt.epochMilliseconds === thread.createdAt.epochMilliseconds &&
                latest.thread.lineage.rootThreadId === thread.lineage.rootThreadId &&
                latest.project.value.createdAt === project.value.createdAt &&
                latest.project.value.archivedAt === null &&
                latest.project.value.deletedAt === null,
              () => unavailable,
            ),
          );
          yield* verify;
          const result = yield* Effect.acquireUseRelease(
            Effect.forkIn(read, lifetime),
            Fiber.join,
            Fiber.interrupt,
          );
          yield* verify;
          return result;
        });
        const readDescendantTool: NonNullable<
          FeatureInvocation["Service"]["readDescendantTool"]
        > = ({ threadId, toolId, input }) =>
          withinInvocation(
            Effect.gen(function* () {
              const unavailable = () => new FeatureDomainReadError({ reason: "unavailable" });
              const tool = tools.find(
                (entry) =>
                  entry.pluginId === request.pluginId &&
                  entry.generation === activation.generation &&
                  entry.declaration.localId === toolId,
              );
              if (
                !tool?.isCurrent() ||
                tool.declaration.access !== "read" ||
                tool.declaration.descendantRead !== true
              )
                return yield* unavailable();
              const result = yield* invoke(
                {
                  pluginId: tool.pluginId,
                  releaseId: tool.releaseId,
                  generation: tool.generation,
                  operationId: tool.declaration.operationId,
                  operationVersion: tool.version,
                  requestId: yield* random.uuidV4(),
                  scope: { environmentId, projectId, threadId },
                  input,
                },
                principal,
                { descendantOf: thread },
              ).pipe(
                // Even the child's codecs must run without the caller's invocation or checkout.
                Effect.updateContext<never, never>(() => Context.empty()),
                Effect.mapError(unavailable),
              );
              return result.value;
            }),
          );
        const readThreadContext = Effect.succeed(
          Object.freeze({
            ...scope,
            projectTitle: project.value.title.slice(0, 2048),
            threadTitle: thread.title.slice(0, 2048),
          }),
        );
        const workerUnavailable = () => new FeatureDomainReadError({ reason: "unavailable" });
        const verifyCheckout = Effect.fn("FeatureInvocation.verifyCheckout")(function* () {
          if (!current() || thread.archivedAt !== null) return yield* workerUnavailable();
          const latest = yield* resolveScope.pipe(Effect.mapError(workerUnavailable));
          if (
            latest.thread === null ||
            latest.thread.archivedAt !== null ||
            latest.thread.createdAt.epochMilliseconds !== thread.createdAt.epochMilliseconds ||
            latest.thread.worktreePath !== thread.worktreePath ||
            latest.project.value.archivedAt !== project.value.archivedAt ||
            latest.project.value.createdAt !== project.value.createdAt ||
            latest.project.value.workspaceRoot !== project.value.workspaceRoot ||
            !current()
          )
            return yield* workerUnavailable();
          if (principal.scopes.includes(AuthFilesystemReadScope)) return "project" as const;
          // A provider's narrower grant belongs to its current turn and exact checkout.
          if (
            checkoutRead &&
            latest.project.value.archivedAt === null &&
            (yield* checkoutRead({
              threadId: thread.id,
              projectId,
              workspaceRoot: project.value.workspaceRoot,
              worktreePath: thread.worktreePath,
            })) &&
            current()
          )
            return "thread" as const;
          return yield* workerUnavailable();
        });
        const readRepositories = Effect.fn("FeatureInvocation.readRepositories")(function* (
          repositoryId?: string,
        ) {
          if (!activation.queryWorker || !evidenceHost) return yield* workerUnavailable();
          const authority = yield* verifyCheckout();
          const repositories = yield* evidenceHost
            .repositories({
              scope,
              ...(repositoryId === undefined ? {} : { repositoryId }),
              threadCheckoutOnly: authority === "thread",
            })
            .pipe(Effect.mapError(workerUnavailable));
          if ((yield* verifyCheckout()) !== authority) return yield* workerUnavailable();
          return repositories;
        });
        const evidence = activation.evidence(scope, Effect.sync(current));
        const readDomainSnapshot = Effect.fn("FeatureInvocation.readDomainSnapshot")(function* (
          domainId: string,
        ) {
          const registration = domainServices?.registry.get(request.pluginId, domainId);
          if (
            isClosed() ||
            domainServices === undefined ||
            registration === undefined ||
            registration.generation !== activation.generation
          ) {
            return yield* new FeatureDomainReadError({ reason: "unavailable" });
          }
          yield* domainServices.store
            .prepare(
              { pluginId: request.pluginId, domainId, scope },
              registration.domain,
              () => !isClosed() && registration.isCurrent(),
            )
            .pipe(
              Effect.mapError(
                (error) =>
                  new FeatureDomainReadError({
                    reason: error.reason === "incompatible" ? "incompatible" : "internal",
                  }),
              ),
            );
          const snapshot = yield* domainServices.store
            .snapshot({ pluginId: request.pluginId, domainId, scope }, registration.domain)
            .pipe(
              Effect.mapError(
                (error) =>
                  new FeatureDomainReadError({
                    reason: error.reason === "incompatible" ? "incompatible" : "internal",
                  }),
              ),
            );
          if (isClosed() || !registration.isCurrent()) {
            return yield* new FeatureDomainReadError({ reason: "unavailable" });
          }
          return freezeSnapshot(snapshot);
        });
        return yield* handler.pipe(
          Effect.provideService(
            PublicFeaturePreviews,
            (yield* previews === undefined
              ? Effect.succeed(null)
              : previews.bind({
                  pluginId: request.pluginId,
                  generation: activation.generation,
                  scope,
                  operationId: request.requestId,
                })) ??
              PublicFeaturePreviews.of({
                open: Effect.fn("PublicFeaturePreviews.open")(() =>
                  Effect.fail(new PluginPreviewError({ code: "unavailable" })),
                ),
                observe: Effect.fn("PublicFeaturePreviews.observe")(() =>
                  Effect.fail(new PluginPreviewError({ code: "unavailable" })),
                ),
                end: Effect.fn("PublicFeaturePreviews.end")(() =>
                  Effect.fail(new PluginPreviewError({ code: "unavailable" })),
                ),
              }),
          ),
          Effect.provideService(FeatureEvidence, {
            ...evidence,
            readWorkspaceWithRepositories: evidence.readWorkspace.pipe(
              Effect.flatMap((workspace) =>
                readRepositories().pipe(
                  Effect.map((repositories) => freezeDecodedInput({ ...workspace, repositories })),
                  Effect.orElseSucceed(() => workspace),
                ),
              ),
            ),
          }),
          Effect.provideService(FeatureInvocation, {
            scope,
            principal: Object.freeze({ sessionId: principal.sessionId }),
            readThreadContext,
            ...(peer?.mode !== "incoming" &&
              !descendantOf && {
                readDescendantTool,
                readDelegationLinks: withinInvocation(
                  Effect.gen(function* () {
                    const unavailable = () => new FeatureDomainReadError({ reason: "unavailable" });
                    if (
                      thread.archivedAt !== null ||
                      project.value.archivedAt !== null ||
                      project.value.deletedAt !== null ||
                      !tools.some(
                        (tool) =>
                          tool.pluginId === request.pluginId &&
                          tool.generation === activation.generation &&
                          tool.declaration.descendantRead === true,
                      )
                    )
                      return yield* unavailable();
                    const rows = yield* threads
                      .readDelegationLinks({
                        threadId: thread.id,
                        rootThreadId: thread.lineage.rootThreadId,
                        projectId,
                        maxDepth: MAX_DESCENDANT_DEPTH,
                      })
                      .pipe(Effect.mapError(unavailable));
                    return freezeDecodedInput({
                      links: rows.slice(0, 1024),
                      partial:
                        rows.length > 1024 ||
                        rows.some((row) => row.depth === MAX_DESCENDANT_DEPTH),
                    });
                  }),
                ),
              }),
            ...(peer?.mode === "outgoing" && {
              listPeers: () => withinInvocation(peer.reads.listPeers()),
              readPeer: (target) => withinInvocation(peer.reads.readPeer(target)),
            }),
            ...(peer?.mode !== "incoming" &&
              providers &&
              activation.hasGenerationTasks && {
                generationModels: Effect.gen(function* () {
                  const unavailable = () => new FeatureDomainReadError({ reason: "unavailable" });
                  const current = () =>
                    invocationLive &&
                    !isClosed() &&
                    thread.archivedAt === null &&
                    activations.get(request.pluginId) === activation &&
                    principal.scopes.includes(AuthOrchestrationReadScope);
                  if (!current()) return yield* unavailable();
                  const models = yield* providers
                    .models(projectId)
                    .pipe(Effect.mapError(unavailable));
                  if (!current()) return yield* unavailable();
                  return models;
                }),
              }),
            queryProjectWorker: Effect.fn("FeatureInvocation.queryProjectWorker")(function* (
              workerId: string,
              resourceId: string,
              input: typeof PluginOperationJson.Type,
              repositoryId?: string,
            ) {
              const query = activation.queryWorker;
              if (!query) return yield* workerUnavailable();
              const repository =
                repositoryId === undefined ? undefined : (yield* readRepositories(repositoryId))[0];
              if (repositoryId !== undefined && repository === undefined)
                return yield* workerUnavailable();
              if (repository === undefined) yield* verifyCheckout();
              const result = yield* query(
                projectId,
                thread.worktreePath,
                workerId,
                resourceId,
                input,
                repository?.root,
              ).pipe(
                Effect.tapError((error) =>
                  Effect.logDebug("Project query failed", { reason: error.reason }),
                ),
                Effect.mapError(workerUnavailable),
              );
              if (repository === undefined) yield* verifyCheckout();
              else if ((yield* readRepositories(repository.id))[0]?.root !== repository.root)
                return yield* workerUnavailable();
              return result;
            }),
            readDomainSnapshot,
          }),
          Effect.provideService(FeatureServiceInvocation, {
            ...invocation,
            scope: Object.freeze({ type: "thread", ...scope }),
          }),
          Effect.updateContext((ambient: Context.Context<Scope.Scope>) =>
            toolInput ? Context.pick(Scope.Scope)(ambient) : ambient,
          ),
        );
      });
      const value = yield* runHandler;
      const encoded = yield* operation.encode(value).pipe(
        Effect.flatMap(decodeJson),
        Effect.mapError(() => failure("internal")),
      );
      const latest = yield* resolveScope;
      if (!principal.scopes.includes(AuthOrchestrationReadScope))
        return yield* failure("forbidden");
      if (!admitted()) return yield* failure("unavailable");
      if (
        latest.project.value.workspaceRoot !== project.value.workspaceRoot ||
        latest.project.value.createdAt !== project.value.createdAt ||
        latest.project.value.archivedAt !== project.value.archivedAt ||
        (descendantOf &&
          latest.thread?.createdAt.epochMilliseconds !== thread?.createdAt.epochMilliseconds) ||
        (latest.thread?.archivedAt === null) !== (thread?.archivedAt === null) ||
        latest.thread?.worktreePath !== thread?.worktreePath
      )
        return yield* failure("invalid-scope");
      return { requestId: request.requestId, value: encoded };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: request.deadlineMs ?? PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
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
    return yield* Effect.acquireUseRelease(
      Effect.forkIn(execute, activation.scope),
      (fiber) =>
        Fiber.await(fiber).pipe(
          Effect.flatMap((result) => (isClosed() ? Effect.fail(failure("unavailable")) : result)),
        ),
      Fiber.interrupt,
    );
  });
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
    const services = domainServices;
    const activation = activations.get(request.pluginId);
    if (!ready || isClosed() || activation === undefined || services?.subscriptions === undefined) {
      return yield* failure("unavailable");
    }
    const declaration = activation.subscriptions.get(request.subscriptionId);
    if (
      activation.releaseId !== request.releaseId ||
      activation.generation !== request.generation ||
      declaration === undefined ||
      declaration.version !== request.subscriptionVersion
    )
      return yield* failure("incompatible");
    const registration = services.registry.get(request.pluginId, declaration.domainId);
    if (registration === undefined || registration.generation !== activation.generation) {
      return yield* failure("unavailable");
    }
    // Scope checks run at admission and each delivery; the journal can outlive its source thread.
    const authorize = Effect.fnUntraced(function* () {
      if (isClosed() || !registration.isCurrent()) return yield* failure("unavailable");
      if (!principal.scopes.includes(AuthOrchestrationReadScope))
        return yield* failure("forbidden");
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
    return services.subscriptions.subscribe(request, declaration, registration).pipe(
      Stream.mapEffect((frame) => authorize().pipe(Effect.as(frame))),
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
  const invokeTool = Effect.fn("FeatureRuntime.invokeTool")(function* (
    input: FeatureToolInput,
    principal: FeaturePrincipal,
  ) {
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const failure = (code: PluginOperationError["code"]) =>
      new PluginOperationError({ requestId, code, retryable: false });
    if (!principal.scopes.includes(AuthOrchestrationReadScope)) return yield* failure("forbidden");
    if (isClosed()) return yield* failure("unavailable");
    if (input.environmentId !== environmentId) return yield* failure("invalid-scope");
    const tool = tools.find((entry) => entry.name === input.name);
    if (tool === undefined || !tool.isCurrent()) return yield* failure("unavailable");
    if (tool.declaration.access !== "read") return yield* failure("forbidden");
    if (input.peer?.mode === "incoming" && tool.declaration.linkedEnvironments !== true)
      return yield* failure("forbidden");
    const thread = yield* threads
      .findThread(input.threadId)
      .pipe(Effect.mapError(() => failure("internal")));
    if (
      thread === null ||
      thread.deletedAt !== null ||
      (input.projectId !== undefined && input.projectId !== thread.projectId)
    )
      return yield* failure("invalid-scope");
    const value = yield* decodeJson(input.input).pipe(
      Effect.mapError(() => failure("invalid-input")),
    );
    const result = yield* invoke(
      {
        pluginId: tool.pluginId,
        releaseId: tool.releaseId,
        generation: tool.generation,
        operationId: tool.declaration.operationId,
        operationVersion: tool.version,
        requestId,
        scope: { environmentId, projectId: thread.projectId, threadId: thread.id },
        input: value,
      },
      principal,
      { toolInput: input },
    );
    if (tool.declaration.resultMedia !== "preview-observation") return result;
    if (previews === undefined) return yield* failure("unavailable");
    const { handle, observation } = yield* decodePreviewToolResult(result.value).pipe(
      Effect.mapError(() => failure("internal")),
    );
    const frame = yield* previews
      .agentFrame(
        {
          session: { ...handle, environmentId, threadId: thread.id },
          pluginId: tool.pluginId,
          generation: tool.generation,
          requestId,
          mediaId: observation.mediaId,
        },
        principal,
      )
      .pipe(Effect.mapError(() => failure("unavailable")));
    return {
      ...result,
      image: {
        bytes: frame.bytes,
        mimeType: frame.contentType,
        ...(frame.image.geometry === undefined ? {} : { geometry: frame.image.geometry }),
      },
    };
  });
  const invokeCommandTool = Effect.fn("FeatureRuntime.invokeCommandTool")(function* (
    input: FeatureCommandToolInput,
    principal: FeaturePrincipal,
  ) {
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const commandId = isCommandId(input.commandId)
      ? input.commandId
      : CommandId.make("invalid-command");
    const failure = (code: PluginCommandError["code"]) =>
      new PluginCommandError({ requestId, commandId, code, retryable: false });
    if (!principal.scopes.includes(AuthOrchestrationOperateScope))
      return yield* failure("forbidden");
    if (isClosed()) return yield* failure("unavailable");
    if (input.environmentId !== environmentId) return yield* failure("invalid-scope");
    const tool = tools.find((entry) => entry.name === input.name);
    if (tool === undefined || !tool.isCurrent()) return yield* failure("unavailable");
    if (tool.declaration.access !== "command") return yield* failure("forbidden");
    if (!isCommandId(input.commandId)) return yield* failure("invalid-input");
    const thread = yield* threads
      .findThread(input.threadId)
      .pipe(Effect.mapError(() => failure("internal")));
    if (thread === null || thread.deletedAt !== null) return yield* failure("invalid-scope");
    const request = yield* decodeCommandRequest({
      pluginId: tool.pluginId,
      releaseId: tool.releaseId,
      generation: tool.generation,
      domainId: tool.declaration.domainId,
      commandName: tool.declaration.commandId,
      commandVersion: tool.declaration.commandVersion,
      requestId,
      commandId: CommandId.make(
        stableId("mcp", principal.sessionId, input.name, tool.declaration.effects, commandId),
      ),
      scope: { environmentId, projectId: thread.projectId, threadId: thread.id },
      input: input.input,
      ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
    }).pipe(Effect.mapError(() => failure("invalid-input")));
    const commits = yield* DomainCommit.DomainCommit;
    const result = yield* commits
      .execute(request, principal, { effects: tool.declaration.effects })
      .pipe(Effect.mapError((error) => new PluginCommandError({ ...error, commandId })));
    return { ...result, commandId };
  });
  return FeatureRuntime.of({
    catalog: Object.freeze(
      selected.plugins.map(({ release }) =>
        catalog.find((entry) => entry.pluginId === release.pluginId)!,
      ),
    ),
    distributionThreadPolicyDefault: selected.defaultThreadPolicySelection,
    tools: Object.freeze(tools),
    subscribe,
    invoke,
    invokeTool,
    invokeCommandTool,
  });
});

export const layerFromSelectionWithDomains = (
  selection: unknown,
  remoteLoader: FeatureRemoteLoader = loadRemote,
  providerPlugins: ReadonlyArray<FeaturePluginIdentity> = [],
) =>
  Layer.effect(
    FeatureRuntime,
    Effect.gen(function* () {
      const registry = yield* DomainRegistry.DomainRegistry;
      const tasks = yield* TaskRegistry.TaskRegistry;
      const store = yield* DomainStore.DomainStore;
      const finalizations = yield* Effect.serviceOption(
        FinalizationContributions.FinalizationContributions,
      );
      const subscriptions = yield* Effect.serviceOption(FeatureSubscriptions.FeatureSubscriptions);
      const resources = yield* Effect.serviceOption(FeatureResources.FeatureResources);
      const contexts = yield* Effect.serviceOption(ContextRegistry.ContextRegistry);
      const contextDeliveries = yield* Effect.serviceOption(
        ContextDeliveryStore.ContextDeliveryStore,
      );
      const threadPolicies = yield* Effect.serviceOption(ThreadPolicyRegistry.ThreadPolicyRegistry);
      const continuations = yield* Effect.serviceOption(
        ThreadPolicyContinuationStore.ThreadPolicyContinuationStore,
      );
      return yield* make(selection, remoteLoader, providerPlugins, {
        registry,
        tasks,
        store,
        ...(Option.isSome(finalizations) ? { finalizations: finalizations.value } : {}),
        ...(Option.isSome(subscriptions) ? { subscriptions: subscriptions.value } : {}),
        ...(Option.isSome(resources) ? { resources: resources.value } : {}),
        ...(Option.isSome(contexts) ? { contexts: contexts.value } : {}),
        ...(Option.isSome(contextDeliveries) ? { contextDeliveries: contextDeliveries.value } : {}),
        ...(Option.isSome(threadPolicies) ? { threadPolicies: threadPolicies.value } : {}),
        ...(Option.isSome(continuations) ? { continuations: continuations.value } : {}),
      });
    }),
  );

const configuredSelection = Effect.gen(function* () {
  const environment = yield* ArtifactStore.selectedEnvironment;
  const providerCatalog = yield* ProviderDriverCatalog.ProviderDriverCatalog;
  const configured = environment.T3CODE_FEATURE_PLUGINS?.trim();
  const selection = configured
    ? yield* decodeSelectionJson(configured).pipe(
        Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })),
      )
    : { format: 1, plugins: [] };
  return { selection, providerPlugins: providerCatalog.providerPlugins ?? [] };
});

export const layerWithDomains = Layer.unwrap(
  configuredSelection.pipe(
    Effect.map(({ selection, providerPlugins }) =>
      layerFromSelectionWithDomains(selection, loadRemote, providerPlugins),
    ),
  ),
).pipe(Layer.provide(FeatureStateStore.layer), Layer.provide(FeatureProjectStorageStore.layer));

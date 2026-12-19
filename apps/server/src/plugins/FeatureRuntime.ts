import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PluginOperationError,
  PluginOperationInput,
  PluginOperationJson,
  type AuthEnvironmentScope,
  type PluginOperationResult,
  type PluginOperationScope,
  type PluginProjectScope,
  type ServerFeaturePlugin,
} from "@t3tools/contracts";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import { FeatureEvidence, FeatureEvidenceError } from "@t3tools/plugin-api/feature-evidence";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import {
  FEATURE_PLUGIN_API_VERSION,
  decodeFeaturePluginSelection,
  isHostedFeatureRelease,
  validateFeatureReleaseCompatibility,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureDomainReadError,
  FeatureInvocation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
  type FeatureOperationHandler,
  type FeatureOperationServices,
} from "@t3tools/plugin-api/feature-server";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import { FeatureState, type FeatureStateSnapshot } from "@t3tools/plugin-api/feature-state";
import {
  readFeatureInstallation,
  type FeatureInstallation,
} from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as ServerConfig from "../config.ts";
import { serveInstalledNode } from "./installedNodeArtifacts.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderDriverCatalog from "../provider/ProviderDriverCatalog.ts";
import { loadNodePluginArtifact, validateNodePluginArtifact } from "./nodeArtifact.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import { ContextRegistry } from "./ContextRegistry.ts";
import { registerFeatureContributions, type ReadDomain } from "./FeatureContributions.ts";
import { DomainRegistry } from "./DomainRegistry.ts";
import { FeatureEvidenceHost, unavailableEvidence } from "./FeatureEvidenceHost.ts";
import {
  acquireFeatureServices,
  bindFeatureServices,
  type ServiceProvider,
} from "./FeatureServiceBindings.ts";
import {
  FeatureProjectStorageStore,
  unavailableProjectStorage,
  type ProjectStorageBinding,
} from "./FeatureProjectStorageStore.ts";
import { FinalizationContributions } from "./FinalizationContributions.ts";
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as ProjectWorkers from "./FeatureProjectWorkers.ts";
import { makeProjectWorkerQueries, makeThreadWorkerQuery } from "./FeatureWorkerInvocation.ts";
import { admitWorkerRead } from "./featureWorkerReadAdmission.ts";

export const FEATURE_PLUGIN_STARTUP_TIMEOUT_MS = 10_000;

export interface FeaturePrincipal {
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

class FeatureHandlerError extends Schema.TaggedError<FeatureHandlerError>()("FeatureHandlerError", {
  cause: Schema.Defect(),
}) {}

export class FeatureRuntime extends Context.Service<
  FeatureRuntime,
  {
    readonly catalog: ReadonlyArray<ServerFeaturePlugin>;
    readonly invoke: (
      input: PluginOperationInput,
      principal: FeaturePrincipal,
    ) => Effect.Effect<PluginOperationResult, PluginOperationError>;
  }
>()("t3/plugins/FeatureRuntime") {}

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
const isRequestId = Schema.is(PluginOperationInput.fields.requestId);
const decodeSelectionJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isPluginOperationError = Schema.is(PluginOperationError);
const isFeatureDomainReadError = Schema.is(FeatureDomainReadError);
const isEvidenceError = Schema.is(FeatureEvidenceError);

function compileOperation(handler: FeatureOperationHandler) {
  return {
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
  readonly releaseId: string;
  readonly generation: string;
  readonly scope: Scope.Closeable;
  readonly operations: ReadonlyMap<string, ReturnType<typeof compileOperation>>;
  readonly queryWorker: ProjectWorkers.QueryProjectWorker | undefined;
  readonly projectStorage?: ProjectStorageBinding;
  readonly readDomain?: ReadDomain;
  readonly bindEvidence?: (
    scope: PluginOperationScope,
    isCurrent: Effect.Effect<boolean>,
  ) => FeatureEvidence["Service"];
}

/** Verified worker resource directories by plugin, supplied from the installed artifact cache. */
export class FeatureResourceRoots extends Context.Reference<ReadonlyMap<string, string>>(
  "t3/plugins/FeatureRuntime/FeatureResourceRoots",
  { defaultValue: () => new Map() },
) {}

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
  const contexts = yield* Effect.serviceOption(ContextRegistry);
  const domains = yield* Effect.serviceOption(DomainRegistry);
  const finalizations = yield* Effect.serviceOption(FinalizationContributions);
  const evidence = yield* Effect.serviceOption(FeatureEvidenceHost);
  const storage = yield* Effect.serviceOption(FeatureProjectStorageStore);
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
    plugins: selected.plugins.filter(({ release }) => isHostedFeatureRelease(release)),
  };
  if (Option.isSome(contexts)) yield* contexts.value.configure(admitted);
  if (Option.isSome(finalizations)) {
    yield* finalizations.value
      .reconcile(admitted)
      .pipe(Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })));
  }
  const random = yield* SecureRandom.SecureRandom;
  const projectWorkers = yield* Effect.serviceOption(ProjectWorkers.FeatureProjectWorkers);
  const resourceRoots = yield* FeatureResourceRoots;
  const parentScope = yield* Effect.scope;
  const activations = new Map<string, Activation & ServiceProvider>();
  const catalog: ServerFeaturePlugin[] = [];
  const providerIdentities = providerPlugins.map(({ pluginId, releaseId, hostApiVersion }) =>
    Object.freeze({ pluginId, releaseId, hostApiVersion }),
  );
  let closed = false;
  const activationScope = yield* Scope.fork(parentScope, "sequential");
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
    }),
  );

  const conflicts = (release: FeaturePluginRelease) =>
    providerIdentities.some(
      (provider) =>
        provider.pluginId === release.pluginId &&
        (provider.releaseId !== release.releaseId ||
          provider.hostApiVersion !== release.hostApiVersion),
    );
  const plan = planFeatureDependencies(
    admitted.plugins.map(({ release }) => release),
    new Set(
      admitted.plugins.flatMap(({ enabled, release }) =>
        enabled && !conflicts(release) ? [release.pluginId] : [],
      ),
    ),
  );
  const positions = new Map(plan.order.map((id, index) => [id, index]));
  const selectedOrder = new Map(
    selected.plugins.map(({ release }, index) => [release.pluginId, index]),
  );
  // Start providers before consumers. The catalog stays in the user's selection order.
  const ordered = plan.plugins.some((plugin) => plugin.services.length > 0)
    ? selected.plugins.toSorted(
        (left, right) =>
          (positions.get(left.release.pluginId) ?? plan.order.length) -
          (positions.get(right.release.pluginId) ?? plan.order.length),
      )
    : selected.plugins;
  for (const { enabled, release } of ordered) {
    const releaseIdentity = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
    };
    if (!isHostedFeatureRelease(release)) {
      catalog.push(
        Object.freeze({ ...releaseIdentity, operations: Object.freeze([]), available: false }),
      );
      if (enabled) {
        yield* Effect.logWarning("Feature plugin uses an unsupported manifest format", {
          pluginId: release.pluginId,
          format: release.format,
        });
      }
      continue;
    }
    const advertised = {
      ...releaseIdentity,
      operations: Object.freeze(
        release.operations.map((operation) => Object.freeze({ ...operation })),
      ),
    };
    const providerConflict = conflicts(release);
    if (!enabled || providerConflict) {
      catalog.push(Object.freeze({ ...advertised, available: false }));
      if (enabled && providerConflict) {
        yield* Effect.logWarning("Feature release conflicts with its provider selection", {
          pluginId: release.pluginId,
        });
      }
      continue;
    }
    const planned = plan.plugins.find((entry) => entry.pluginId === release.pluginId);
    if (
      !planned ||
      planned.unavailable ||
      planned.services.some(
        ({ required, provider }) => required && (!provider || !activations.has(provider.pluginId)),
      )
    ) {
      catalog.push(Object.freeze({ ...advertised, available: false }));
      yield* Effect.logWarning("Feature service dependency unavailable", {
        pluginId: release.pluginId,
      });
      continue;
    }
    const scope = yield* Scope.fork(activationScope, "sequential");
    const isCurrent = () =>
      !closed &&
      scope.state._tag !== "Closed" &&
      activations.get(release.pluginId)?.scope === scope;
    const bindings = bindFeatureServices({
      pluginId: release.pluginId,
      environmentId,
      bindings: planned.services,
      activations,
      isCurrent,
    });
    const ready = yield* Deferred.make<void>();
    const candidate = Effect.gen(function* () {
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
        yield* stateStore.reserve({ format: 1, plugins: [{ enabled, release }] });
        const retained = yield* stateStore.inspect(release.state.namespace);
        if (retained !== null && release.state.schemaVersion < retained.minimumReaderVersion) {
          return yield* new FeatureActivationError({
            cause: "The selected release cannot read the stored feature state.",
          });
        }
      }
      const module = yield* Effect.tryPromise({
        try: () => remoteLoader(release),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      const plugin = yield* Effect.try({
        try: () => validateServerFeaturePluginIdentity(module, release),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      if (plugin.projectStorage && Option.isNone(storage))
        return yield* new FeatureActivationError({ cause: "Project storage is unavailable." });
      const projectStorage =
        plugin.projectStorage && Option.isSome(storage)
          ? storage.value.bind({
              pluginId: release.pluginId,
              environmentId,
              collections: plugin.projectStorage,
              isCurrent,
            })
          : unavailableProjectStorage;
      const bindEvidence = makeEvidenceBinding(release, Option.getOrUndefined(evidence), isCurrent);
      if (release.evidence && !bindEvidence)
        return yield* new FeatureActivationError({
          cause: "Declared feature evidence is unavailable.",
        });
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
            resourceRoot: resourceRoots.get(release.pluginId),
            state,
            projectStorage,
            services: bindings,
            awaitReady: Deferred.await(ready),
            ...(Option.isSome(evidence) ? { evidence: evidence.value } : {}),
            isCurrent,
          })
          .pipe(
            Scope.provide(scope),
            Effect.mapError((cause) => new FeatureActivationError({ cause })),
          );
      }
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A remote failure is unknown until the host wraps it at this boundary.
      const handlers = yield* plugin.activate.pipe(
        Effect.provideService(FeatureState, state),
        Effect.provideService(FeatureProjectStorage, projectStorage.reader),
        Effect.provideService(FeatureServices, bindings),
        Scope.provide(scope),
        Effect.updateContext<never, never>(() => Context.empty()),
        Effect.mapError((cause) => new FeatureActivationError({ cause })),
      );
      const operations = yield* Effect.try({
        try: () => compileFeatureOperations(handlers, release),
        catch: (cause) => new FeatureActivationError({ cause }),
      });
      const generation = yield* random.uuidV4();
      const provider = yield* acquireFeatureServices({
        plugin,
        scope,
        state,
        bindings,
        projectStorage,
      });
      const contributions = yield* registerFeatureContributions({
        release,
        plugin,
        generation,
        projectStorage,
        queryWorker,
        bindEvidence,
        services: bindings,
        isCurrent,
        isOpen: () => !closed && scope.state._tag !== "Closed",
      }).pipe(Scope.provide(scope));
      return {
        releaseId: release.releaseId,
        generation,
        scope,
        operations,
        queryWorker,
        projectStorage,
        ...provider,
        ...contributions,
        ...(bindEvidence && { bindEvidence }),
      };
    }).pipe(Effect.timeout(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS));
    const result = yield* Effect.exit(candidate);
    if (closed) {
      yield* Scope.close(scope, result);
      catalog.push(Object.freeze({ ...advertised, available: false }));
      continue;
    }
    if (Exit.isSuccess(result)) {
      activations.set(release.pluginId, result.value);
      yield* Deferred.succeed(ready, undefined);
      yield* result.value.notify;
      catalog.push(
        Object.freeze({
          ...advertised,
          available: true,
          generation: result.value.generation,
          ...(result.value.domains && { domains: result.value.domains }),
        }),
      );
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

  catalog.sort(
    (left, right) => selectedOrder.get(left.pluginId)! - selectedOrder.get(right.pluginId)!,
  );
  const invoke = yield* makeFeatureInvoker(activations, () => closed);
  if (Option.isSome(contexts)) yield* contexts.value.finish;
  return FeatureRuntime.of({ catalog: Object.freeze(catalog), invoke });
});

function makeEvidenceBinding(
  release: FeaturePluginRelease,
  host: FeatureEvidenceHost["Service"] | undefined,
  admitted: () => boolean,
): Activation["bindEvidence"] {
  const version = release.evidence?.version;
  if (!version || !host) return undefined;
  return (scope, current) =>
    host.bind({ scope, version, isCurrent: Effect.map(current, (ok) => ok && admitted()) });
}

export function compileFeatureOperations(handlers: unknown, release: FeaturePluginRelease) {
  return new Map(
    validateFeatureOperationHandlers(handlers, release).map((handler) => [
      handler.definition.localId,
      compileOperation(handler),
    ]),
  );
}

// Invocation checks the current activation on each call and again before delivery.
// Loading and release compatibility are handled only at activation.
export const makeFeatureInvoker = Effect.fn("FeatureRuntime.makeInvoker")(function* (
  activations: ReadonlyMap<string, Activation>,
  isClosed: () => boolean,
) {
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const checkouts = yield* Effect.serviceOption(CheckoutIdentity.FeatureCheckoutIdentity);
  const repositories = yield* Effect.serviceOption(ProjectRepositories.FeatureProjectRepositories);
  const environmentId = yield* identity.getEnvironmentId;
  const invoke = Effect.fn("FeatureRuntime.invoke")(function* (
    input: PluginOperationInput,
    principal: FeaturePrincipal,
  ) {
    const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
    const failure = (code: PluginOperationError["code"], retryable = false) =>
      new PluginOperationError({ requestId, code, retryable });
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
    // A thread scope never reaches a project handler, and a project scope never names a thread.
    if (operation.scope !== (requestScope.type === "project" ? "project" : "thread"))
      return yield* failure("invalid-scope");
    const mapHandlerError =
      (verify: Effect.Effect<void, PluginOperationError>) => (error: FeatureHandlerError) =>
        isFeatureDomainReadError(error.cause)
          ? Effect.fail(failure(error.cause.reason))
          : isEvidenceError(error.cause)
            ? Effect.fail(
                failure(error.cause.reason === "invalid-scope" ? "invalid-scope" : "unavailable"),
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
    const isCurrent = () =>
      !isClosed() &&
      activation.scope.state._tag !== "Closed" &&
      activations.get(request.pluginId) === activation;
    const storageReader = (activation.projectStorage ?? unavailableProjectStorage).reader;

    const projectExecution = Effect.fn("FeatureRuntime.projectExecution")(function* (
      projectScope: PluginProjectScope,
    ) {
      if (projectScope.environmentId !== environmentId) return yield* failure("invalid-scope");
      const found = yield* projects
        .get(projectScope.projectId)
        .pipe(Effect.mapError(() => failure("internal")));
      if (Option.isNone(found) || found.value.archivedAt !== null)
        return yield* failure("invalid-scope");
      const project = found.value;
      const serviceUnavailable = () => new FeatureServiceError({ reason: "unavailable" });
      const verifyProject = Effect.gen(function* () {
        if (!isCurrent()) return yield* serviceUnavailable();
        const latest = yield* projects
          .get(project.projectId)
          .pipe(Effect.mapError(serviceUnavailable));
        if (
          Option.isNone(latest) ||
          latest.value.archivedAt !== null ||
          latest.value.createdAt !== project.createdAt ||
          latest.value.workspaceRoot !== project.workspaceRoot ||
          !isCurrent()
        )
          return yield* serviceUnavailable();
        return latest.value;
      });
      const verifyDelivery = verifyProject.pipe(
        Effect.asVoid,
        Effect.mapError(() => failure("unavailable")),
      );
      // The project row and its registered repositories are the authority. No thread is read.
      const queries =
        activation.queryWorker !== undefined &&
        Option.isSome(checkouts) &&
        Option.isSome(repositories) &&
        principal.scopes.includes(AuthFilesystemReadScope)
          ? makeProjectWorkerQueries({
              query: activation.queryWorker,
              project,
              verifyProject,
              checkouts: checkouts.value,
              repositories: repositories.value,
            })
          : {};
      const decoded = yield* operation
        .decode(request.input)
        .pipe(Effect.mapError(() => failure("invalid-input")));
      const invocation = FeatureServiceInvocation.of({
        scope: Object.freeze({
          type: "project" as const,
          environmentId,
          projectId: project.projectId,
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
        // Finish plugin cleanup before checking the project for delivery.
        Effect.scoped,
        // The erased registry also holds thread handlers. Drop ambient services so a project
        // handler cannot reach a FeatureInvocation or any other host capability.
        Effect.updateContext<never, never>(() => Context.empty()),
        Effect.catchTags({ FeatureHandlerError: mapHandlerError(verifyDelivery) }),
      );
      const encoded = yield* operation.encode(value).pipe(
        Effect.flatMap(decodeJson),
        Effect.mapError(() => failure("internal")),
      );
      yield* verifyDelivery;
      return { requestId: request.requestId, value: encoded };
    });

    const threadExecution = (threadScope: PluginOperationScope) => {
      const resolveScope = Effect.gen(function* () {
        if (threadScope.environmentId !== environmentId) return yield* failure("invalid-scope");
        const project = yield* projects
          .get(threadScope.projectId)
          .pipe(Effect.mapError(() => failure("internal")));
        if (Option.isNone(project)) return yield* failure("invalid-scope");
        const thread = yield* threads
          .findThread(threadScope.threadId)
          .pipe(Effect.mapError(() => failure("internal")));
        if (
          thread === null ||
          thread.deletedAt !== null ||
          thread.projectId !== project.value.projectId ||
          (operation.requiresCheckout &&
            (thread.archivedAt !== null || project.value.archivedAt !== null))
        ) {
          return yield* failure("invalid-scope");
        }
        return { project: project.value, thread };
      });
      return Effect.gen(function* () {
        if (operation.requiresCheckout && !principal.scopes.includes(AuthFilesystemReadScope))
          return yield* failure("forbidden");
        const { project, thread } = yield* resolveScope;
        const sameCheckout = Effect.gen(function* () {
          const latest = yield* resolveScope;
          if (
            latest.project.createdAt !== project.createdAt ||
            latest.project.workspaceRoot !== project.workspaceRoot ||
            latest.thread.createdAt.epochMilliseconds !== thread.createdAt.epochMilliseconds ||
            latest.thread.worktreePath !== thread.worktreePath
          )
            return yield* failure("invalid-scope");
        });
        const verifyCheckout =
          operation.requiresCheckout ||
          activation.bindEvidence ||
          (activation.projectStorage && activation.projectStorage !== unavailableProjectStorage)
            ? sameCheckout
            : Effect.void;
        const admission = admitWorkerRead({
          scopes: principal.scopes,
          environmentId,
          requestedEnvironmentId: threadScope.environmentId,
          project,
          invoking: thread,
          ancestry: () => undefined,
        });
        const queryProjectWorker =
          activation.queryWorker !== undefined &&
          Option.isSome(checkouts) &&
          Option.isSome(repositories) &&
          admission.admitted
            ? makeThreadWorkerQuery({
                query: activation.queryWorker,
                scope: threadScope,
                workspaceRoot: project.workspaceRoot,
                worktreePath: thread.worktreePath,
                verifyScope: Effect.suspend(() =>
                  isCurrent() ? sameCheckout : Effect.fail(failure("unavailable")),
                ),
                checkouts: checkouts.value,
                repositories: repositories.value,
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
        const readThreadContext = Effect.succeed(
          Object.freeze({
            ...scope,
            projectTitle: project.title.slice(0, 2048),
            threadTitle: thread.title.slice(0, 2048),
          }),
        );
        const principalIdentity = Object.freeze({ sessionId: principal.sessionId });
        const evidence =
          activation.bindEvidence?.(
            scope,
            sameCheckout.pipe(Effect.match({ onFailure: () => false, onSuccess: isCurrent })),
          ) ?? unavailableEvidence("undeclared");
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The admitted remote's error is validated with its declared codec below.
        const value = yield* Effect.suspend(() => operation.handle(decoded)).pipe(
          Effect.mapError((cause) => new FeatureHandlerError({ cause })),
          Effect.provideService(FeatureEvidence, evidence),
          Effect.provideService(FeatureProjectStorage, storageReader),
          Effect.provideService(FeatureServiceInvocation, {
            scope: Object.freeze({ type: "thread" as const, ...scope }),
            principal: principalIdentity,
            pluginId: request.pluginId,
            consumerPluginId: request.pluginId,
          }),
          Effect.provideService(FeatureInvocation, {
            scope,
            principal: principalIdentity,
            readThreadContext,
            readDomainSnapshot:
              activation.readDomain?.(scope) ??
              (() => Effect.fail(new FeatureDomainReadError({ reason: "unavailable" }))),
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
          Effect.updateContext<never, never>(() => Context.empty()),
          Effect.catchTags({ FeatureHandlerError: mapHandlerError(verifyCheckout) }),
        );
        const encoded = yield* operation.encode(value).pipe(
          Effect.flatMap(decodeJson),
          Effect.mapError(() => failure("internal")),
        );
        yield* verifyCheckout;
        return { requestId: request.requestId, value: encoded };
      });
    };
    const execute = (
      requestScope.type === "project"
        ? projectExecution(requestScope)
        : threadExecution(requestScope)
    ).pipe(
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
    // Closing the host interrupts its forked calls. Report that as unavailable, while an
    // interrupted caller still propagates its own interruption through acquireUseRelease.
    return yield* Effect.acquireUseRelease(
      Effect.forkIn(execute, activation.scope),
      (fiber) =>
        Fiber.await(fiber).pipe(
          Effect.flatMap((exit) =>
            Exit.isFailure(exit) &&
            Cause.hasInterrupts(exit.cause) &&
            (isClosed() || activation.scope.state._tag === "Closed")
              ? Effect.fail(failure("unavailable"))
              : exit,
          ),
        ),
      Fiber.interrupt,
    );
  });
  return invoke;
});

export const layerFromSelection = (
  selection: unknown,
  remoteLoader: FeatureRemoteLoader = loadRemote,
  providerPlugins: ReadonlyArray<FeaturePluginIdentity> = [],
) => Layer.effect(FeatureRuntime, make(selection, remoteLoader, providerPlugins));

export const layerEmpty = Layer.succeed(FeatureRuntime, {
  catalog: [],
  invoke: Effect.fn("FeatureRuntime.invoke")(({ requestId }: PluginOperationInput) =>
    Effect.fail(new PluginOperationError({ requestId, code: "unavailable", retryable: false })),
  ),
});

export class InstalledFeatures extends Context.Reference<FeatureInstallation | undefined>(
  "t3/plugins/InstalledFeatures",
  { defaultValue: () => undefined },
) {}

export const layerInstalled = Layer.effect(
  InstalledFeatures,
  Effect.gen(function* () {
    if ((yield* HostProcess.Environment).T3CODE_FEATURE_PLUGINS !== undefined) return undefined;
    const { stateDir, featureActivation } = yield* ServerConfig.ServerConfig;
    const installed = yield* readFeatureInstallation(stateDir, featureActivation).pipe(
      Effect.catch(() =>
        Effect.logWarning("Cannot read installed features. Run t3 plugins feature status.").pipe(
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

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const configured = environment.T3CODE_FEATURE_PLUGINS?.trim();
    const installation = yield* InstalledFeatures;
    const selection = configured
      ? yield* decodeSelectionJson(configured).pipe(
          Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })),
        )
      : installation?.nodeFiles.size
        ? yield* serveInstalledNode(installation).pipe(
            Effect.mapError((cause) => new FeaturePluginSelectionError({ cause })),
          )
        : installation?.selection;
    const providerCatalog = yield* ProviderDriverCatalog.ProviderDriverCatalog;
    return layerFromSelection(
      selection ?? { format: 1, plugins: [] },
      loadRemote,
      providerCatalog.providerPlugins ?? [],
    ).pipe(
      Layer.provide(FeatureStateStore.layer),
      Layer.provide(
        Layer.succeed(
          FeatureResourceRoots,
          configured
            ? new Map<string, string>()
            : (installation?.resourceRoots ?? new Map<string, string>()),
        ),
      ),
    );
  }),
);

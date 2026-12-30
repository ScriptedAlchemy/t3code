import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  type EnvironmentSupervisor,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { invokeClientService } from "@t3tools/client-runtime/client-feature-services";
import {
  needsCodePlugin,
  projectCodeFailure,
  projectCodeIndexBadge,
} from "@t3tools/client-runtime/projectCode";
import {
  createFeatureCommandTransport,
  executeFeatureCommand,
  resolveFeatureCommand,
} from "@t3tools/client-runtime/rpc/feature-commands";
import {
  invokeFeatureOperation,
  resolveFeatureOperation,
} from "@t3tools/client-runtime/rpc/feature-operations";
import {
  resolveFeatureSubscription,
  resolveProjectCollectionWatch,
  watchProjectCollection as watchCollection,
  watchFeatureSubscription,
} from "@t3tools/client-runtime/rpc/feature-subscriptions";
import { requestInSession, type RpcSession } from "@t3tools/client-runtime/rpc";
import {
  createThreadPolicyTransports,
  readFeatureThreadPolicy,
  rebindFeatureThreadPolicy,
  recoverFeatureThreadPolicy,
} from "@t3tools/client-runtime/rpc/thread-policies";
import {
  environmentConnectionAtom,
  provideAtomRuntime,
  runEnvironmentCommand,
  withEnvironmentRpcPermissions,
} from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import type { ProjectCodeQueryInput } from "@t3tools/contracts/projectCode";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  FeatureClientProvider,
  type FeatureClient,
  type FeatureInvocationScope,
  type FeatureReadScope,
  type FeatureResult,
  type FeatureThreadPolicyResult,
} from "@t3tools/plugin-api/feature-client";
import type { FeatureServiceDefinition } from "@t3tools/plugin-api/feature-services";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useLocale, useMessages, type M } from "gt-react";
import {
  useInsertionEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { environmentSession, readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { createFeatureClientLifetime, type FeatureClientLifetime } from "./featureClientLifetime";
import { createHostThreadPolicyClient } from "./hostThreadPolicyClient";
import {
  useWebServiceContainer,
  getWebServiceContainer,
  WebServiceAdmission,
} from "./uiComposition";
import type { WebServiceContainer, WebServiceOwner } from "./webServices";

/** A project owner has no thread; it admits only `{ type: "project" }` scopes for its project. */
export interface HostFeatureScope {
  readonly environmentId: string;
  readonly projectId?: string | null;
  readonly threadId?: string | null;
}

const pluginsInvokeScope = CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pluginsInvoke];
const pluginsCommandScope = CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.pluginsCommand];
const featureCommandTransport = createFeatureCommandTransport(connectionAtomRuntime);
const threadPolicyTransports = createThreadPolicyTransports(connectionAtomRuntime);

const readConnection = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentConnectionAtom(connectionAtomRuntime, environmentId));

function supportsProjectCode(
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  environmentId: EnvironmentId,
  pluginId?: string,
) {
  // The index can include nested repositories, and neither its matches nor its refresh events
  // carry a folder proof. An unidentified consumer must satisfy every participating release.
  return (
    config?.environment.environmentId === environmentId &&
    !config.featurePlugins?.some(
      (plugin) => (pluginId === undefined || plugin.pluginId === pluginId) && plugin.projectFolder,
    ) &&
    config.environment.capabilities.projectCode === true
  );
}

const connectedSession = (value: ReturnType<typeof readConnection>): RpcSession | null => {
  const connection = AsyncResult.getOrElse(value, () => null);
  return connection?.[0].phase === "connected" ? Option.getOrNull(connection[1]) : null;
};

export function createHostFeatureClient(
  owner: HostFeatureScope,
  session: RpcSession | null,
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  canRead: boolean,
  canReadFiles: boolean,
  lifetime: FeatureClientLifetime,
  canOperate = false,
  m?: M,
  pluginId?: string,
): FeatureClient {
  const projectId = owner.projectId ?? null;
  const threadId = owner.threadId ?? null;
  const ownsProject = (scope: FeatureReadScope) =>
    projectId !== null &&
    scope.environmentId === owner.environmentId &&
    scope.projectId === projectId;
  const ownsThread = (scope: FeatureReadScope) =>
    threadId !== null &&
    ownsProject(scope) &&
    "threadId" in scope &&
    scope.threadId === threadId &&
    (!("type" in scope) || scope.type === undefined || scope.type === "thread");
  // A panel may reach its containing project without sending its thread to a project handler.
  const owns = (scope: FeatureInvocationScope) =>
    "type" in scope && scope.type === "environment"
      ? !("projectId" in scope) &&
        !("threadId" in scope) &&
        scope.environmentId === owner.environmentId
      : ownsInProject(scope);
  const ownsInProject = (scope: FeatureReadScope) =>
    "type" in scope && scope.type === "project" && !("threadId" in scope)
      ? ownsProject(scope)
      : ownsThread(scope);
  const environmentId = EnvironmentId.make(owner.environmentId);
  const runPolicyRequest = async <Value,>(
    operation: Effect.Effect<
      FeatureThreadPolicyResult<Value>,
      never,
      EnvironmentSupervisor.EnvironmentSupervisor
    >,
    signal: AbortSignal,
  ): Promise<FeatureThreadPolicyResult<Value>> => {
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) => registry.run(environmentId, operation)),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    );
    const result = await Effect.runPromiseExit(request, { signal });
    if (Exit.isSuccess(result)) return result.value;
    throw Cause.squash(result.cause);
  };
  const policyRequestOptions = (deadlineMs: number | undefined) => ({
    ...(session === null ? {} : { expectedSession: session }),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  const threadPolicy = createHostThreadPolicyClient({
    owner,
    connectedEnvironmentId: session === null ? null : (config?.environment.environmentId ?? null),
    canRead,
    canOperate,
    lifetime,
    read: (input, options) =>
      runPolicyRequest(
        readFeatureThreadPolicy(
          {
            scope: input.scope,
            ...(input.beforeRevision === undefined ? {} : { beforeRevision: input.beforeRevision }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          },
          {
            ...policyRequestOptions(options.deadlineMs),
            send: (expectedSession, payload) =>
              threadPolicyTransports.read.run(appAtomRegistry, {
                environmentId,
                input: { ...payload, expectedSession },
              }),
          },
        ),
        options.signal,
      ),
    rebind: (input, options) =>
      runPolicyRequest(
        rebindFeatureThreadPolicy(input, {
          ...policyRequestOptions(options.deadlineMs),
          send: (expectedSession, payload) =>
            threadPolicyTransports.rebind.run(appAtomRegistry, {
              environmentId,
              input: { ...payload, expectedSession },
            }),
        }),
        options.signal,
      ),
    recover: (input, options) =>
      runPolicyRequest(
        recoverFeatureThreadPolicy(input, {
          ...policyRequestOptions(options.deadlineMs),
          send: (expectedSession, payload) =>
            threadPolicyTransports.recover.run(appAtomRegistry, {
              environmentId,
              input: { ...payload, expectedSession },
            }),
        }),
        options.signal,
      ),
  });
  const availability = (
    ...[identity, operation, scope]: Parameters<FeatureClient["availability"]>
  ): ReturnType<typeof resolveFeatureOperation> => {
    if (!lifetime.isActive()) return { available: false, code: "unavailable" };
    if (!owns(scope)) return { available: false, code: "invalid-scope" };
    if (session === null) return { available: false, code: "unavailable" };
    if (!canRead || (operation.requiresCheckout && !canReadFiles))
      return { available: false, code: "forbidden" };
    return resolveFeatureOperation(config, identity, operation, scope);
  };
  const invoke: FeatureClient["invoke"] = async (identity, operation, input, options) => {
    if (!lifetime.isActive() || options.signal?.aborted)
      return { ok: false, code: "cancelled", retryable: false };
    const scope = { ...options.scope };
    const available = availability(identity, operation, scope);
    if (!available.available || session === null) {
      return {
        ok: false,
        code: available.available ? "unavailable" : available.code,
        retryable: false,
      };
    }
    const lifetimeRequest = lifetime.begin(options.signal);
    if (lifetimeRequest === null) return { ok: false, code: "cancelled", retryable: false };
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        registry.run(
          EnvironmentId.make(owner.environmentId),
          invokeFeatureOperation(identity, operation, input, {
            scope,
            requestId: SecureRandom.uuidV4Unsafe(),
            expectedSession: session,
            expectedGeneration: available.generation,
            ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
          }),
        ),
      ),
      withEnvironmentRpcPermissions(connectionAtomRuntime, appAtomRegistry),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    );
    const result = await Effect.runPromiseExit(request, { signal: lifetimeRequest.signal });
    lifetimeRequest.release();
    // A disconnect or downgrade may settle the request before React replaces this client.
    if (lifetimeRequest.signal.aborted || !lifetime.isActive())
      return { ok: false, code: "cancelled", retryable: false };
    if (Exit.isSuccess(result)) return result.value;
    return {
      ok: false,
      code: Cause.hasInterrupts(result.cause) ? "cancelled" : "unavailable",
      retryable: false,
    };
  };
  const commandAvailability = (
    ...[identity, domainId, definition, scope]: Parameters<FeatureClient["commandAvailability"]>
  ): ReturnType<typeof resolveFeatureCommand> => {
    if (!lifetime.isActive() || session === null) return { available: false, code: "unavailable" };
    const scopeType = ("type" in scope && scope.type) || "thread";
    if (!owns(scope) || scopeType !== (definition.scope ?? "thread"))
      return { available: false, code: "invalid-scope" };
    if (!canOperate) return { available: false, code: "forbidden" };
    return resolveFeatureCommand(config, identity, domainId, definition, scope);
  };
  const command: FeatureClient["command"] = async (
    identity,
    domainId,
    definition,
    input,
    options,
  ) => {
    const { commandId } = options;
    const failure = (
      code: "cancelled" | "invalid-scope" | "unavailable" | "forbidden",
      uncertain = false,
    ) => ({
      ok: false as const,
      commandId,
      code,
      retryable: code === "unavailable" || uncertain,
      uncertain,
    });
    if (!lifetime.isActive() || options.signal?.aborted) return failure("cancelled");
    const scope = { ...options.scope };
    if (session === null) return failure("unavailable");
    const selected = commandAvailability(identity, domainId, definition, scope);
    if (!selected.available && (selected.code === "invalid-scope" || selected.code === "forbidden"))
      return failure(selected.code);
    const lifetimeRequest = lifetime.begin(options.signal);
    if (lifetimeRequest === null) return failure("cancelled");
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        registry.run(
          environmentId,
          executeFeatureCommand(identity, domainId, definition, input, {
            scope,
            commandId,
            requestId: SecureRandom.uuidV4Unsafe(),
            expectedSession: session,
            expectedGeneration: selected.available ? selected.generation : null,
            send: (expectedSession, payload) =>
              featureCommandTransport.run(appAtomRegistry, {
                environmentId,
                input: { ...payload, expectedSession },
              }),
            ...(options.confirmed && { confirmed: options.confirmed }),
            ...(options.expectedRevision === undefined
              ? {}
              : { expectedRevision: options.expectedRevision }),
            ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
          }),
        ),
      ),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    );
    const result = await Effect.runPromiseExit(request, { signal: lifetimeRequest.signal });
    lifetimeRequest.release();
    if (lifetimeRequest.signal.aborted || !lifetime.isActive()) return failure("cancelled", true);
    if (Exit.isSuccess(result)) return result.value;
    return failure(Cause.hasInterrupts(result.cause) ? "cancelled" : "unavailable", true);
  };
  const subscriptionAvailability = (
    ...[identity, subscription, scope]: Parameters<FeatureClient["subscriptionAvailability"]>
  ): ReturnType<typeof resolveFeatureSubscription> => {
    if (!lifetime.isActive() || session === null) return { available: false, code: "unavailable" };
    if (!ownsThread(scope)) return { available: false, code: "invalid-scope" };
    if (!canRead) return { available: false, code: "forbidden" };
    return resolveFeatureSubscription(config, identity, subscription, scope);
  };
  const watchInLifetime = async (
    options: { readonly signal?: AbortSignal },
    checkScope: () => boolean,
    watch: ReturnType<typeof watchCollection>,
  ): ReturnType<FeatureClient["watch"]> => {
    const stopped = (code: "cancelled" | "invalid-scope" | "forbidden" | "unavailable") => ({
      ok: false as const,
      code,
      retryable: false,
    });
    if (!lifetime.isActive() || options.signal?.aborted) return stopped("cancelled");
    if (!checkScope()) return stopped("invalid-scope");
    if (!canRead) return stopped("forbidden");
    const lifetimeRequest = lifetime.begin(options.signal);
    if (lifetimeRequest === null) return stopped("cancelled");
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) => registry.run(environmentId, watch)),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    );
    const result = await Effect.runPromiseExit(request, { signal: lifetimeRequest.signal });
    lifetimeRequest.release();
    if (lifetimeRequest.signal.aborted || !lifetime.isActive()) return stopped("cancelled");
    if (Exit.isSuccess(result)) return result.value;
    return stopped(Cause.hasInterrupts(result.cause) ? "cancelled" : "unavailable");
  };
  const watch: FeatureClient["watch"] = (identity, subscription, options) => {
    const scope = { ...options.scope };
    return watchInLifetime(
      options,
      () => ownsThread(scope),
      watchFeatureSubscription(identity, subscription, {
        ...options,
        scope,
        createRequestId: SecureRandom.uuidV4Unsafe,
      }),
    );
  };
  const projectCollectionAvailability: FeatureClient["projectCollectionAvailability"] = (
    identity,
    collectionId,
    scope,
  ) => {
    if (!lifetime.isActive() || session === null) return { available: false, code: "unavailable" };
    if (!ownsInProject(scope)) return { available: false, code: "invalid-scope" };
    if (!canRead || (pluginId !== undefined && pluginId !== identity.pluginId))
      return { available: false, code: "forbidden" };
    return resolveProjectCollectionWatch(config, identity, collectionId, scope);
  };
  const watchProjectCollection: FeatureClient["watchProjectCollection"] = async (
    identity,
    collectionId,
    options,
  ) => {
    if (pluginId !== undefined && pluginId !== identity.pluginId)
      return { ok: false, code: "forbidden", retryable: false };
    const scope = { ...options.scope };
    return watchInLifetime(
      options,
      () => ownsInProject(scope),
      watchCollection(identity, collectionId, {
        ...options,
        scope,
        createRequestId: SecureRandom.uuidV4Unsafe,
      }),
    );
  };
  const projectSymbolSearch: FeatureClient["projectSymbolSearch"] =
    projectId !== null &&
    session !== null &&
    canReadFiles &&
    m !== undefined &&
    supportsProjectCode(config, environmentId, pluginId)
      ? {
          checkoutDescription:
            threadId === null
              ? m(msg("Search the project's current checkout."))
              : m(msg("Current worktree")),
          search: async (text, signal) => {
            const query = text.trim();
            const readConfig = () =>
              appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
            const hasCapability = () => supportsProjectCode(readConfig(), environmentId, pluginId);
            if (!query || !hasCapability() || signal.aborted) return null;
            const method = WS_METHODS.projectCodeQuery;
            const input = {
              projectId: ProjectId.make(projectId),
              ...(threadId === null ? {} : { threadId: ThreadId.make(threadId) }),
              query: { operation: "search", text: query, limit: 10 },
            } satisfies ProjectCodeQueryInput;
            const pending = lifetime.begin(signal);
            if (pending === null) return null;
            const request = runEnvironmentCommand(
              environmentId,
              requestInSession(session, method, input),
              { method, input },
            ).pipe(provideAtomRuntime(appAtomRegistry, connectionAtomRuntime));
            const result = await Effect.runPromiseExit(request, { signal: pending.signal });
            pending.release();
            if (pending.signal.aborted || !lifetime.isActive() || !hasCapability()) return null;
            if (Exit.isFailure(result)) {
              const failure = projectCodeFailure(Cause.squash(result.cause));
              const indexNotice = needsCodePlugin(failure) ? errorDisplayMessage(failure, m) : null;
              return indexNotice === null ? null : { symbols: [], indexNotice };
            }
            const { coverage, index, matches } = result.value;
            if (coverage.state === "unavailable") {
              return index?.state === "unindexed" || index?.state === "indexing"
                ? { symbols: [], indexNotice: projectCodeIndexBadge(index, m).detail }
                : null;
            }
            return {
              symbols: matches.map(({ symbol: { name, kind, path, startLine } }) => ({
                name,
                kind,
                path,
                startLine,
              })),
            };
          },
        }
      : undefined;
  return {
    ...(projectSymbolSearch === undefined ? {} : { projectSymbolSearch }),
    threadPolicy,
    availability,
    invoke,
    commandAvailability,
    command,
    subscriptionAvailability,
    watch,
    projectCollectionAvailability,
    watchProjectCollection,
  };
}

/** Calls the mounted owner's web services. Every call ends with the client's lifetime. */
export function createWebServiceClient(
  container: WebServiceContainer,
  owner: WebServiceOwner | null,
  lifetime: FeatureClientLifetime,
): NonNullable<FeatureClient["service"]> {
  return async <Input, Output, Error>(
    pluginId: string,
    localId: string,
    definition: FeatureServiceDefinition<Input, Output, Error>,
    input: Input,
  ): Promise<FeatureResult<Output, Error>> => {
    if (owner === null) return { ok: false, code: "unavailable", retryable: true };
    const admission = lifetime.begin();
    if (admission === null) return { ok: false, code: "cancelled", retryable: false };
    try {
      const result = await invokeClientService(
        container,
        // The browser holds no session identity. Server data stays behind the operation RPC.
        { owner, pluginId, principal: { sessionId: "web-client" }, signal: admission.signal },
        localId,
        definition,
        input,
      );
      if (admission.signal.aborted || !lifetime.isActive())
        return { ok: false, code: "cancelled", retryable: false };
      return result;
    } finally {
      admission.release();
    }
  };
}

function webServiceOwner(
  scope: HostFeatureScope,
  session: RpcSession | null,
): WebServiceOwner | null {
  return session === null
    ? null
    : {
        environmentId: EnvironmentId.make(scope.environmentId),
        projectId: scope.projectId == null ? null : ProjectId.make(scope.projectId),
        threadId: scope.threadId == null ? null : ThreadId.make(scope.threadId),
        session,
      };
}

function useServiceStatus(
  container: WebServiceContainer,
  owner: WebServiceOwner | null,
  status: "blocked" | "withheld",
) {
  return useSyncExternalStore(
    container.subscribe,
    () => owner && container[status](owner),
    () => null,
  );
}

export function hasRequiredWebServices(scope: HostFeatureScope, pluginId: string) {
  const session = connectedSession(readConnection(EnvironmentId.make(scope.environmentId)));
  const owner = webServiceOwner(scope, session);
  return owner !== null && getWebServiceContainer().blocked(owner)?.has(pluginId) === false;
}

export function useComposerWebServices(scope: HostFeatureScope) {
  const session = useAtomValue(
    environmentConnectionAtom(connectionAtomRuntime, EnvironmentId.make(scope.environmentId)),
    connectedSession,
  );
  const container = useWebServiceContainer();
  const owner = webServiceOwner(scope, session);
  // A validator-only composer has no rendered plugin surface to retain its providers.
  useRetainWebServices(container, container.hasServiceValidators ? owner : null);
  return useServiceStatus(container, owner, "withheld");
}

function useRetainWebServices(container: WebServiceContainer, owner: WebServiceOwner | null) {
  const environmentId = owner?.environmentId;
  const projectId = owner?.projectId;
  const threadId = owner?.threadId;
  const session = owner?.session;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a disconnect releases the owner and a replacement session acquires fresh providers
  useLayoutEffect(() => {
    if (
      environmentId === undefined ||
      projectId === undefined ||
      threadId === undefined ||
      session === undefined
    )
      return;
    return container.retain({ environmentId, projectId, threadId, session });
  }, [container, environmentId, projectId, threadId, session]);
}

function WebServiceScope(props: {
  readonly container: WebServiceContainer;
  readonly owner: WebServiceOwner | null;
  readonly children?: ReactNode;
}) {
  const { container, owner } = props;
  useRetainWebServices(container, owner);
  const blocked = useServiceStatus(container, owner, "blocked");
  return <WebServiceAdmission value={blocked}>{props.children}</WebServiceAdmission>;
}

export function HostFeatureClientProvider(props: {
  readonly pluginId: string;
  readonly scope: HostFeatureScope;
  /** A contribution's registration. Withdrawing it revokes the client before React unmounts it. */
  readonly isCurrent?: (() => boolean) | undefined;
  readonly subscribe?: ((listener: () => void) => () => void) | undefined;
  readonly children?: ReactNode;
}) {
  const { isCurrent, subscribe, pluginId } = props;
  const m = useMessages();
  const locale = useLocale();
  const projectId = props.scope.projectId ?? null;
  const threadId = props.scope.threadId ?? null;
  const environmentId = EnvironmentId.make(props.scope.environmentId);
  const session = useAtomValue(
    environmentConnectionAtom(connectionAtomRuntime, environmentId),
    connectedSession,
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, pluginsInvokeScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canOperate = useEnvironmentScope(environmentId, pluginsCommandScope);
  const container = useWebServiceContainer();
  const projectSearchLocale =
    projectId !== null && canReadFiles && supportsProjectCode(config, environmentId, pluginId)
      ? locale
      : null;
  const bind = () => {
    // Downgrades and disconnects revoke this client before the replacement render commits.
    const lifetime = createFeatureClientLifetime(
      () =>
        isCurrent?.() !== false &&
        connectedSession(readConnection(environmentId)) === session &&
        (!canRead || readEnvironmentScope(environmentId, pluginsInvokeScope)) &&
        (!canOperate || readEnvironmentScope(environmentId, pluginsCommandScope)) &&
        (!canReadFiles || readEnvironmentScope(environmentId, AuthFilesystemReadScope)),
    );
    const owner = webServiceOwner({ environmentId, projectId, threadId }, session);
    const featureClient: FeatureClient = {
      ...createHostFeatureClient(
        { environmentId, projectId, threadId },
        session,
        config,
        canRead,
        canReadFiles,
        lifetime,
        canOperate,
        m,
        pluginId,
      ),
      service: createWebServiceClient(container, owner, lifetime),
    };
    return {
      lifetime,
      featureClient,
      isCurrent,
      subscribe,
      projectSearchLocale,
      pluginId,
      environmentId,
      projectId,
      threadId,
      session,
      container,
      owner,
      canRead,
      canReadFiles,
      canOperate,
      environment: config?.environment.environmentId,
      plugins: config?.featurePlugins,
    };
  };
  const [binding, setBinding] = useState(bind);
  if (
    binding.pluginId !== pluginId ||
    binding.isCurrent !== isCurrent ||
    binding.subscribe !== subscribe ||
    binding.projectSearchLocale !== projectSearchLocale ||
    binding.environmentId !== environmentId ||
    binding.projectId !== projectId ||
    binding.threadId !== threadId ||
    binding.session !== session ||
    binding.container !== container ||
    binding.canRead !== canRead ||
    binding.canReadFiles !== canReadFiles ||
    binding.canOperate !== canOperate ||
    binding.environment !== config?.environment.environmentId ||
    binding.plugins !== config?.featurePlugins
  )
    setBinding(bind());
  const { featureClient, lifetime, subscribe: watchRegistration } = binding;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke the previous client's requests before replacement consumers run layout effects
  useInsertionEffect(() => lifetime.dispose, [lifetime]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- own cancellation through Strict Mode disconnect and reconnect, and on paired-session loss
  useLayoutEffect(() => {
    lifetime.resume();
    const revoke = () => {
      if (!lifetime.isActive()) lifetime.dispose();
    };
    const stops = [
      appAtomRegistry.subscribe(
        environmentConnectionAtom(connectionAtomRuntime, binding.environmentId),
        revoke,
      ),
      appAtomRegistry.subscribe(environmentSession.sessionStateAtom(binding.environmentId), revoke),
      watchRegistration?.(revoke),
    ];
    revoke();
    return () => {
      for (const stop of stops) stop?.();
      lifetime.dispose();
    };
  }, [lifetime, binding.environmentId, watchRegistration]);
  return (
    <FeatureClientProvider client={featureClient}>
      <WebServiceScope container={binding.container} owner={binding.owner}>
        {props.children}
      </WebServiceScope>
    </FeatureClientProvider>
  );
}

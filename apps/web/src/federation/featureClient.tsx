import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentRegistry,
  type EnvironmentSupervisor,
} from "@t3tools/client-runtime/connection";
import {
  createThreadPolicyTransports,
  readFeatureThreadPolicy,
  rebindFeatureThreadPolicy,
  recoverFeatureThreadPolicy,
} from "@t3tools/client-runtime/rpc/thread-policies";
import {
  invokeFeatureOperation,
  resolveFeatureOperation,
} from "@t3tools/client-runtime/rpc/feature-operations";
import {
  executeFeatureCommand,
  resolveFeatureCommand,
  createFeatureCommandTransport,
} from "@t3tools/client-runtime/rpc/feature-commands";
import {
  resolveFeatureSubscription,
  watchFeatureSubscription,
} from "@t3tools/client-runtime/rpc/feature-subscriptions";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import {
  environmentConnectionAtom,
  provideAtomRuntime,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import {
  FeatureClientProvider,
  type FeatureClient,
  type FeatureResult,
  type FeatureReadScope,
  type FeatureScope,
  type FeatureThreadPolicyResult,
} from "@t3tools/plugin-api/feature-client";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
  resolveFeatureService,
  type FeatureServiceDefinition,
} from "@t3tools/plugin-api/feature-services";
import type { UiViewScope } from "@t3tools/plugin-api/ui";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { AsyncResult } from "effect/reactivity";
import { useInsertionEffect, useLayoutEffect, useState, type ReactNode } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { getWebServiceContainer } from "./uiComposition";
import { createFeatureClientLifetime } from "./featureClientLifetime";
import { createHostThreadPolicyClient } from "./hostThreadPolicyClient";
import type { WebServiceContainer, WebServiceOwner } from "./webServices";

const isFeatureServiceError = Schema.is(FeatureServiceError);
const featureCommandTransport = createFeatureCommandTransport(connectionAtomRuntime);
const threadPolicyTransports = createThreadPolicyTransports(connectionAtomRuntime);

interface HostFeatureOwner {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
}

const isThreadScope = (scope: FeatureReadScope): scope is FeatureScope => "threadId" in scope;

/** A read is bound to the owner's project. A thread read must also match its thread. */
const ownsReadScope = (owner: HostFeatureOwner, scope: FeatureReadScope) =>
  scope.environmentId === owner.environmentId &&
  scope.projectId === owner.projectId &&
  (!isThreadScope(scope) || scope.threadId === owner.threadId);

const unavailableFeatureClient: FeatureClient = {
  availability: () => ({ available: false, code: "unavailable" }),
  commandAvailability: () => ({ available: false, code: "unavailable" }),
  subscriptionAvailability: () => ({ available: false, code: "unavailable" }),
  invoke: async () => ({ ok: false, code: "unavailable", retryable: false }),
  service: async () => ({ ok: false, code: "unavailable", retryable: false }),
  watch: async () => ({ ok: false, code: "unavailable", retryable: false }),
  command: async (_identity, _domain, _definition, _input, options) => ({
    ok: false,
    commandId: options.commandId,
    code: "unavailable",
    retryable: false,
    uncertain: false,
  }),
  threadPolicy: {
    availability: () => ({ available: false, code: "unavailable" }),
    read: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
    rebind: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
    recover: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
  },
};

export function createHostFeatureClient(
  owner: HostFeatureOwner,
  session: RpcSession | null,
  config: ServerConfig | null,
  canRead: boolean,
  canOperate: boolean,
  lifetime: ReturnType<typeof createFeatureClientLifetime>,
  container: WebServiceContainer,
): FeatureClient {
  const ownsScope = (scope: FeatureScope) =>
    scope.environmentId === owner.environmentId &&
    scope.projectId === owner.projectId &&
    scope.threadId === owner.threadId;
  const runPolicyEffect = async <Value,>(
    operation: Effect.Effect<
      FeatureThreadPolicyResult<Value>,
      never,
      EnvironmentSupervisor.EnvironmentSupervisor
    >,
    signal: AbortSignal,
  ): Promise<FeatureThreadPolicyResult<Value>> => {
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        registry.run(EnvironmentId.make(owner.environmentId), operation),
      ),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    );
    const result = await Effect.runPromiseExit(request, { signal });
    if (Exit.isSuccess(result)) return result.value;
    throw result.cause;
  };
  const threadPolicy = createHostThreadPolicyClient({
    owner,
    connectedEnvironmentId: session === null ? null : (config?.environment.environmentId ?? null),
    canRead,
    canOperate,
    lifetime,
    read: (input, options) =>
      runPolicyEffect(
        readFeatureThreadPolicy(
          {
            scope: input.scope,
            ...(input.beforeRevision === undefined ? {} : { beforeRevision: input.beforeRevision }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          },
          {
            ...(session === null ? {} : { expectedSession: session }),
            ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
            send: (expectedSession, payload) =>
              threadPolicyTransports.read.run(appAtomRegistry, {
                environmentId: EnvironmentId.make(owner.environmentId),
                input: { ...payload, expectedSession },
              }),
          },
        ),
        options.signal,
      ),
    rebind: (input, options) =>
      runPolicyEffect(
        rebindFeatureThreadPolicy(input, {
          ...(session === null ? {} : { expectedSession: session }),
          ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
          send: (expectedSession, payload) =>
            threadPolicyTransports.rebind.run(appAtomRegistry, {
              environmentId: EnvironmentId.make(owner.environmentId),
              input: { ...payload, expectedSession },
            }),
        }),
        options.signal,
      ),
    recover: (input, options) =>
      runPolicyEffect(
        recoverFeatureThreadPolicy(input, {
          ...(session === null ? {} : { expectedSession: session }),
          ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
          send: (expectedSession, payload) =>
            threadPolicyTransports.recover.run(appAtomRegistry, {
              environmentId: EnvironmentId.make(owner.environmentId),
              input: { ...payload, expectedSession },
            }),
        }),
        options.signal,
      ),
  });
  const availability: FeatureClient["availability"] = (identity, operation, scope) => {
    if (!lifetime.isActive()) return { available: false, code: "unavailable" };
    if (!ownsReadScope(owner, scope)) return { available: false, code: "invalid-scope" };
    if (session === null) return { available: false, code: "unavailable" };
    if (!canRead) return { available: false, code: "forbidden" };
    return resolveFeatureOperation(config, identity, operation, scope);
  };
  const invoke: FeatureClient["invoke"] = async (identity, operation, input, options) => {
    if (!lifetime.isActive() || options.signal?.aborted)
      return { ok: false, code: "cancelled", retryable: false };
    const available = availability(identity, operation, options.scope);
    if (!available.available || session === null) {
      return {
        ok: false,
        code: available.available ? "unavailable" : available.code,
        retryable: false,
      };
    }
    const selected = resolveFeatureOperation(config, identity, operation, options.scope);
    if (!selected.available) return { ok: false, code: selected.code, retryable: false };
    const lifetimeRequest = lifetime.begin(options.signal);
    if (lifetimeRequest === null) return { ok: false, code: "cancelled", retryable: false };
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        registry.run(
          EnvironmentId.make(owner.environmentId),
          invokeFeatureOperation(identity, operation, input, {
            scope: options.scope,
            requestId: SecureRandom.uuidV4Unsafe(),
            expectedSession: session,
            expectedGeneration: selected.generation,
            ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
          }),
        ),
      ),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    );
    const result = await Effect.runPromiseExit(request, { signal: lifetimeRequest.signal });
    lifetimeRequest.release();
    if (lifetimeRequest.signal.aborted) return { ok: false, code: "cancelled", retryable: false };
    if (Exit.isSuccess(result)) return result.value;
    return {
      ok: false,
      code: Cause.hasInterrupts(result.cause) ? "cancelled" : "unavailable",
      retryable: false,
    };
  };
  const commandAvailability: FeatureClient["commandAvailability"] = (
    identity,
    domainId,
    definition,
    scope,
  ) => {
    if (!lifetime.isActive()) return { available: false, code: "unavailable" };
    if (!ownsScope(scope)) return { available: false, code: "invalid-scope" };
    if (session === null) return { available: false, code: "unavailable" };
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
    const failure = (
      code: "cancelled" | "invalid-scope" | "unavailable" | "forbidden",
      uncertain = false,
    ) => ({
      ok: false as const,
      commandId: options.commandId,
      code,
      retryable: code === "unavailable" || uncertain,
      uncertain,
    });
    if (!lifetime.isActive() || options.signal?.aborted) return failure("cancelled");
    if (!ownsScope(options.scope)) return failure("invalid-scope");
    if (!canOperate) return failure("forbidden");
    if (session === null) return failure("unavailable");
    const lifetimeRequest = lifetime.begin(options.signal);
    if (lifetimeRequest === null) return failure("cancelled");
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        registry.run(
          EnvironmentId.make(owner.environmentId),
          executeFeatureCommand(identity, domainId, definition, input, {
            scope: options.scope,
            commandId: options.commandId,
            requestId: SecureRandom.uuidV4Unsafe(),
            expectedSession: session,
            send: (expectedSession, input) =>
              featureCommandTransport.run(appAtomRegistry, {
                environmentId: EnvironmentId.make(owner.environmentId),
                input: { ...input, expectedSession },
              }),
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
    if (lifetimeRequest.signal.aborted) return failure("cancelled", true);
    if (Exit.isSuccess(result)) return result.value;
    return failure(Cause.hasInterrupts(result.cause) ? "cancelled" : "unavailable", true);
  };
  const subscriptionAvailability: FeatureClient["subscriptionAvailability"] = (
    identity,
    subscription,
    scope,
  ) => {
    if (!lifetime.isActive()) return { available: false, code: "unavailable" };
    if (!ownsScope(scope)) return { available: false, code: "invalid-scope" };
    if (!canRead) return { available: false, code: "forbidden" };
    if (session === null) return { available: false, code: "unavailable" };
    return resolveFeatureSubscription(config, identity, subscription, scope);
  };
  const watch: FeatureClient["watch"] = async (identity, subscription, options) => {
    if (!lifetime.isActive() || options.signal?.aborted)
      return { ok: false, code: "cancelled", retryable: false };
    if (!ownsScope(options.scope)) return { ok: false, code: "invalid-scope", retryable: false };
    if (!canRead) return { ok: false, code: "forbidden", retryable: false };
    const lifetimeRequest = lifetime.begin(options.signal);
    if (lifetimeRequest === null) return { ok: false, code: "cancelled", retryable: false };
    const request = EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) =>
        registry.run(
          EnvironmentId.make(owner.environmentId),
          watchFeatureSubscription(identity, subscription, {
            scope: options.scope,
            createRequestId: SecureRandom.uuidV4Unsafe,
            onUpdate: options.onUpdate,
            ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
          }),
        ),
      ),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    );
    try {
      const result = await Effect.runPromiseExit(request, { signal: lifetimeRequest.signal });
      if (lifetimeRequest.signal.aborted) return { ok: false, code: "cancelled", retryable: false };
      if (Exit.isSuccess(result)) return result.value;
      return {
        ok: false,
        code: Cause.hasInterrupts(result.cause) ? "cancelled" : "unavailable",
        retryable: false,
      };
    } finally {
      lifetimeRequest.release();
    }
  };
  const service: FeatureClient["service"] = async <Input, Output, Error>(
    pluginId: string,
    localId: string,
    definition: FeatureServiceDefinition<Input, Output, Error>,
    input: Input,
  ): Promise<FeatureResult<Output, Error>> => {
    if (!lifetime.isActive()) return { ok: false, code: "cancelled", retryable: false };
    if (session === null) return { ok: false, code: "unavailable", retryable: false };
    const scope = {
      environmentId: EnvironmentId.make(owner.environmentId),
      projectId: owner.projectId === null ? null : ProjectId.make(owner.projectId),
      threadId: owner.threadId === null ? null : ThreadId.make(owner.threadId),
    };
    const services = container.forOwner({ ...scope, session });
    if (services === undefined) return { ok: false, code: "unavailable", retryable: false };
    const invocationScope =
      scope.projectId === null
        ? { type: "environment" as const, environmentId: scope.environmentId }
        : scope.threadId === null
          ? {
              type: "project" as const,
              environmentId: scope.environmentId,
              projectId: scope.projectId,
            }
          : {
              type: "thread" as const,
              environmentId: scope.environmentId,
              projectId: scope.projectId,
              threadId: scope.threadId,
            };
    const request = resolveFeatureService(localId, definition).pipe(
      Effect.provideService(FeatureServices, container.bind(services, pluginId)),
      Effect.flatMap((binding) =>
        binding.status === "bound"
          ? binding.invoke(input).pipe(
              Effect.provideService(FeatureServiceInvocation, {
                scope: invocationScope,
                // The browser holds no session identity; authorization stays at the operation RPC.
                principal: { sessionId: "web-client" },
                pluginId,
                consumerPluginId: pluginId,
              }),
            )
          : Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
      ),
      Effect.scoped,
      Effect.result,
    );
    const admission = lifetime.begin();
    if (admission === null) return { ok: false, code: "cancelled", retryable: false };
    try {
      const exit = await Effect.runPromiseExit(request, { signal: admission.signal });
      if (admission.signal.aborted) return { ok: false, code: "cancelled", retryable: false };
      if (Exit.isFailure(exit)) return { ok: false, code: "unavailable", retryable: false };
      const result = exit.value;
      if (Result.isFailure(result)) {
        const error = result.failure;
        return isFeatureServiceError(error)
          ? { ok: false, code: "unavailable", retryable: false }
          : { ok: false, code: "unavailable", retryable: false, pluginError: error as Error };
      }
      return { ok: true, value: result.success as Output };
    } finally {
      admission.release();
    }
  };
  return {
    threadPolicy,
    service,
    availability,
    invoke,
    commandAvailability,
    command,
    subscriptionAvailability,
    watch,
  };
}

interface HostClientContribution {
  readonly isCurrent?: (() => boolean) | undefined;
  readonly subscribe?: ((listener: () => void) => () => void) | undefined;
}

function useHostFeatureConnection(ownerEnvironmentId: string) {
  const environmentId = EnvironmentId.make(ownerEnvironmentId);
  const connection = useAtomValue(
    environmentConnectionAtom(connectionAtomRuntime, environmentId),
    (value) => AsyncResult.getOrElse(value, () => null),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperate = useAtomValue(featureCommandTransport.permissionAtom(environmentId));
  const session = connection?.[0].phase === "connected" ? Option.getOrNull(connection[1]) : null;
  return { session, config, canRead, canOperate };
}

export function useHostFeatureReadOperations(scope: FeatureScope) {
  const { session, config, canRead } = useHostFeatureConnection(scope.environmentId);
  if (session === null || !canRead) return [];
  return (config?.featurePlugins ?? []).flatMap((plugin) => {
    if (plugin.hostApiVersion !== "1") return [];
    const identity = {
      pluginId: plugin.pluginId,
      releaseId: plugin.releaseId,
      hostApiVersion: "1" as const,
    };
    return plugin.operations
      .filter(
        (operation) =>
          operation.access === "read" &&
          resolveFeatureOperation(config, identity, operation, scope).available,
      )
      .map((operation) => ({ ...identity, ...operation }));
  });
}

export function HostFeatureClientProvider(
  props: HostClientContribution & {
    readonly scope: UiViewScope;
    readonly readOnly?: boolean;
    readonly children?: ReactNode;
  },
) {
  const { environmentId, projectId, threadId } = props.scope;
  if (!environmentId)
    return (
      <FeatureClientProvider client={unavailableFeatureClient}>
        {props.children}
      </FeatureClientProvider>
    );
  const owner = { environmentId, projectId: projectId ?? null, threadId: threadId ?? null };
  return (
    <ConnectedHostFeatureClientProvider
      key={JSON.stringify([owner.environmentId, owner.projectId, owner.threadId])}
      owner={owner}
      readOnly={props.readOnly === true}
      isCurrent={props.isCurrent}
      subscribe={props.subscribe}
    >
      {props.children}
    </ConnectedHostFeatureClientProvider>
  );
}

function ConnectedHostFeatureClientProvider(props: {
  readonly readOnly: boolean;
  readonly owner: HostFeatureOwner;
  readonly isCurrent: HostClientContribution["isCurrent"];
  readonly subscribe: HostClientContribution["subscribe"];
  readonly children?: ReactNode;
}) {
  const connection = useHostFeatureConnection(props.owner.environmentId);
  return <SessionFeatureClientProvider {...props} {...connection} />;
}

export function SessionFeatureClientProvider(
  props: HostClientContribution & {
    readonly owner: HostFeatureOwner;
    readonly children?: ReactNode;
    readonly session: RpcSession | null;
    readonly config: ServerConfig | null;
    readonly canRead: boolean;
    readonly canOperate: boolean;
    readonly readOnly?: boolean;
  },
) {
  const { owner, isCurrent, subscribe, readOnly = false, session, config, canRead } = props;
  const canOperate = !readOnly && props.canOperate;
  const container = getWebServiceContainer();
  const createBinding = () => {
    const lifetime = createFeatureClientLifetime(isCurrent);
    const client = createHostFeatureClient(
      owner,
      session,
      config,
      canRead,
      canOperate,
      lifetime,
      container,
    );
    return {
      session,
      container,
      isCurrent,
      readOnly,
      canRead,
      canOperate,
      lifetime,
      environmentId: config?.environment.environmentId,
      plugins: config?.featurePlugins,
      // Project services can perform writes outside the command transport.
      featureClient: readOnly ? { ...client, service: unavailableFeatureClient.service } : client,
    };
  };
  const [binding, setBinding] = useState(createBinding);
  if (
    binding.session !== session ||
    binding.container !== container ||
    binding.isCurrent !== isCurrent ||
    binding.readOnly !== readOnly ||
    binding.canRead !== canRead ||
    binding.canOperate !== canOperate ||
    binding.environmentId !== config?.environment.environmentId ||
    binding.plugins !== config?.featurePlugins
  )
    setBinding(createBinding());
  const { lifetime, featureClient } = binding;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke stale clients before replacement consumers run layout effects
  useInsertionEffect(() => lifetime.dispose, [lifetime]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes outstanding calls when the session or mounted owner changes
  useLayoutEffect(() => {
    lifetime.resume();
    const revoke = () => {
      if (isCurrent?.() === false) lifetime.dispose();
    };
    const unsubscribe = subscribe?.(revoke);
    revoke();
    return () => {
      unsubscribe?.();
      lifetime.dispose();
    };
  }, [lifetime, isCurrent, subscribe]);
  return (
    <FeatureClientProvider client={featureClient}>
      {!readOnly && <WebServiceScope container={container} owner={owner} session={session} />}
      {props.children}
    </FeatureClientProvider>
  );
}

function WebServiceScope({
  container,
  owner,
  session,
}: {
  container: WebServiceContainer;
  owner: HostFeatureOwner;
  session: RpcSession | null;
}) {
  const { environmentId, projectId, threadId } = owner;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acquires and releases scoped web services as the mounted owner changes
  useLayoutEffect(() => {
    if (session === null) return;
    const scopedOwner: WebServiceOwner = {
      environmentId: EnvironmentId.make(environmentId),
      projectId: projectId === null ? null : ProjectId.make(projectId),
      threadId: threadId === null ? null : ThreadId.make(threadId),
      session,
    };
    return container.retain(scopedOwner);
  }, [container, environmentId, projectId, threadId, session]);
  return null;
}

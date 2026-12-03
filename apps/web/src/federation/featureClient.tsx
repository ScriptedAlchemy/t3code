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
import type { ComposerSnapshot } from "@t3tools/plugin-api/ui";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { AsyncResult } from "effect/reactivity";
import { useLayoutEffect, useState, type ReactNode } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession, useEnvironmentScope } from "../state/session";
import { getWebServiceContainer } from "./uiComposition";
import { createFeatureClientLifetime } from "./featureClientLifetime";
import { createHostThreadPolicyClient } from "./hostThreadPolicyClient";
import type { ScopedWebServices, WebServiceContainer } from "./webServices";

const isFeatureServiceError = Schema.is(FeatureServiceError);
const featureCommandTransport = createFeatureCommandTransport(connectionAtomRuntime);
const threadPolicyTransports = createThreadPolicyTransports(connectionAtomRuntime);

function createHostFeatureClient(
  owner: Pick<ComposerSnapshot, "environmentId" | "projectId" | "threadId">,
  session: RpcSession | null,
  config: ServerConfig | null,
  canRead: boolean,
  canOperate: boolean,
  lifetime: ReturnType<typeof createFeatureClientLifetime>,
  services: ScopedWebServices | null,
  container: WebServiceContainer | null,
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
    if (!ownsScope(scope)) return { available: false, code: "invalid-scope" };
    if (session === null) return { available: false, code: "unavailable" };
    if (!canRead) return { available: false, code: "forbidden" };
    return resolveFeatureOperation(config, identity, operation, scope);
  };
  const invoke: FeatureClient["invoke"] = async (identity, operation, input, options) => {
    if (options.signal?.aborted) return { ok: false, code: "cancelled", retryable: false };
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
    if (options.signal?.aborted) return failure("cancelled");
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
    if (!ownsScope(scope)) return { available: false, code: "invalid-scope" };
    if (!canRead) return { available: false, code: "forbidden" };
    if (session === null) return { available: false, code: "unavailable" };
    return resolveFeatureSubscription(config, identity, subscription, scope);
  };
  const watch: FeatureClient["watch"] = async (identity, subscription, options) => {
    if (options.signal?.aborted) return { ok: false, code: "cancelled", retryable: false };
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
    if (services === null || container === null)
      return { ok: false, code: "unavailable", retryable: false };
    const request = resolveFeatureService(localId, definition).pipe(
      Effect.provideService(FeatureServices, container.bind(services, pluginId)),
      Effect.flatMap((binding) =>
        binding.status === "bound"
          ? binding.invoke(input).pipe(
              Effect.provideService(FeatureServiceInvocation, {
                scope: {
                  type: "thread",
                  environmentId: EnvironmentId.make(owner.environmentId),
                  projectId: ProjectId.make(owner.projectId!),
                  threadId: ThreadId.make(owner.threadId!),
                },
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
    const result = await Effect.runPromise(request);
    if (Result.isFailure(result)) {
      const error = result.failure;
      return isFeatureServiceError(error)
        ? { ok: false, code: "unavailable", retryable: false }
        : { ok: false, code: "unavailable", retryable: false, pluginError: error as Error };
    }
    return { ok: true, value: result.success as Output };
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

export function HostFeatureClientProvider(props: {
  readonly snapshot: ComposerSnapshot;
  readonly children?: ReactNode;
}) {
  const [lifetime] = useState(createFeatureClientLifetime);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns invocation admission and cancellation across surface disposal and Strict Mode reconnects
  useLayoutEffect(() => {
    lifetime.resume();
    return lifetime.dispose;
  }, [lifetime]);
  const { environmentId: ownerEnvironmentId, projectId, threadId } = props.snapshot;
  const environmentId = EnvironmentId.make(ownerEnvironmentId);
  const connection = useAtomValue(
    environmentConnectionAtom(connectionAtomRuntime, environmentId),
    (value) => AsyncResult.getOrElse(value, () => null),
  );
  const config = useAtomValue(environmentSession.initialConfigValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperate = useAtomValue(featureCommandTransport.permissionAtom(environmentId));
  const session = connection?.[0].phase === "connected" ? Option.getOrNull(connection[1]) : null;
  const owner = { environmentId: ownerEnvironmentId, projectId, threadId };
  const services = useScopedWebServices(owner);
  const client = createHostFeatureClient(
    owner,
    session,
    config,
    canRead,
    canOperate,
    lifetime,
    services.scoped,
    services.container,
  );
  return <FeatureClientProvider client={client}>{props.children}</FeatureClientProvider>;
}

type ScopedServicesState =
  | { readonly phase: "pending" }
  | { readonly phase: "ready"; readonly scoped: ScopedWebServices | null }
  | { readonly phase: "failed" };

/**
 * Acquires the web service container for the mounted owner. The owner key already changes on
 * thread or project switch, so the previous owner is released and the next is acquired here.
 */
function useScopedWebServices(
  owner: Pick<ComposerSnapshot, "environmentId" | "projectId" | "threadId">,
): { readonly scoped: ScopedWebServices | null; readonly container: WebServiceContainer | null } {
  const container = getWebServiceContainer();
  const unmounted = owner.projectId === null || owner.threadId === null;
  const [state, setState] = useState<ScopedServicesState>({ phase: "pending" });
  const { environmentId, projectId, threadId } = owner;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acquires and releases scoped web services as the mounted owner changes
  useLayoutEffect(() => {
    if (projectId === null || threadId === null) return;
    let current = true;
    let acquired: ScopedWebServices | null = null;
    const scopedOwner = {
      environmentId: EnvironmentId.make(environmentId),
      projectId: ProjectId.make(projectId),
      threadId: ThreadId.make(threadId),
    };
    void Effect.runPromise(container.acquire(scopedOwner)).then(
      (scoped) => {
        if (!current) {
          void container.release(scoped);
          return;
        }
        acquired = scoped;
        setState({ phase: "ready", scoped });
      },
      () => {
        if (current) setState({ phase: "failed" });
      },
    );
    return () => {
      current = false;
      if (acquired !== null) void container.release(acquired);
    };
  }, [container, environmentId, projectId, threadId]);
  // With no thread mounted there is nothing to acquire; derive that instead of syncing state for it.
  if (unmounted) return { scoped: null, container: null };
  return state.phase === "ready"
    ? { scoped: state.scoped, container }
    : { scoped: null, container: null };
}

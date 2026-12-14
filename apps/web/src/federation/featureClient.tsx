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
import { AuthOrchestrationReadScope, EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import {
  FeatureClientProvider,
  type FeatureClient,
  type FeatureScope,
  type FeatureThreadPolicyResult,
} from "@t3tools/plugin-api/feature-client";
import type { ComposerSnapshot } from "@t3tools/plugin-api/ui";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { AsyncResult } from "effect/reactivity";
import { useInsertionEffect, useLayoutEffect, useState, type ReactNode } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentScope } from "../state/session";
import { serverEnvironment } from "../state/server";
import { createFeatureClientLifetime } from "./featureClientLifetime";
import { createHostThreadPolicyClient } from "./hostThreadPolicyClient";

const featureCommandTransport = createFeatureCommandTransport(connectionAtomRuntime);
const threadPolicyTransports = createThreadPolicyTransports(connectionAtomRuntime);

function createHostFeatureClient(
  owner: Pick<ComposerSnapshot, "environmentId" | "projectId" | "threadId">,
  session: RpcSession | null,
  config: ServerConfig | null,
  canRead: boolean,
  canOperate: boolean,
  lifetime: ReturnType<typeof createFeatureClientLifetime>,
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
    if (!lifetime.isActive()) return { available: false, code: "unavailable" };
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
  return {
    threadPolicy,
    availability,
    invoke,
    commandAvailability,
    command,
    subscriptionAvailability,
    watch,
  };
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

export function HostFeatureClientProvider(props: {
  readonly snapshot: Pick<ComposerSnapshot, "environmentId" | "projectId" | "threadId">;
  readonly readOnly?: boolean;
  readonly children?: ReactNode;
}) {
  const { environmentId: ownerEnvironmentId, projectId, threadId } = props.snapshot;
  const connection = useHostFeatureConnection(ownerEnvironmentId);
  const { session, config, canRead } = connection;
  const canOperate = !props.readOnly && connection.canOperate;
  const createBinding = () => {
    const lifetime = createFeatureClientLifetime();
    const owner = { environmentId: ownerEnvironmentId, projectId, threadId };
    return {
      ownerEnvironmentId,
      projectId,
      threadId,
      session,
      config,
      canRead,
      canOperate,
      lifetime,
      featureClient: createHostFeatureClient(owner, session, config, canRead, canOperate, lifetime),
    };
  };
  const [binding, setBinding] = useState(createBinding);
  // Provider refreshes do not change feature authority or cancel an active read.
  if (
    binding.ownerEnvironmentId !== ownerEnvironmentId ||
    binding.projectId !== projectId ||
    binding.threadId !== threadId ||
    binding.session !== session ||
    binding.config?.environment.environmentId !== config?.environment.environmentId ||
    binding.config?.featurePlugins !== config?.featurePlugins ||
    binding.canRead !== canRead ||
    binding.canOperate !== canOperate
  ) {
    setBinding(createBinding());
  }
  const { lifetime } = binding;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes retained clients before replacement consumers run layout effects
  useInsertionEffect(() => lifetime.dispose, [lifetime]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns invocation admission and cancellation across surface disposal and Strict Mode reconnects
  useLayoutEffect(() => {
    lifetime.resume();
    return lifetime.dispose;
  }, [lifetime]);
  return (
    <FeatureClientProvider client={binding.featureClient}>{props.children}</FeatureClientProvider>
  );
}

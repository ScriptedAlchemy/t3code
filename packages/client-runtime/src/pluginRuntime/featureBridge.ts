import {
  FeatureOperationDeclaration,
  PluginInvocationScope,
  ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type { FeatureInvocationScope, FeatureResult } from "@t3tools/plugin-api/feature-client";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { invokeFeatureOperation, resolveFeatureOperation } from "../rpc/featureOperations.ts";
import { provideAtomRuntime, withEnvironmentRpcPermissions } from "../state/runtime.ts";

const Id = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));

/**
 * What a runtime page needs to answer a plugin's availability questions without a round trip:
 * the owner its client is bound to, the admitted releases' declarations and the session's grants.
 * The host checks every call again against its own current state.
 */
export const FeatureBridgeContext = Schema.Struct({
  owner: Schema.Struct({
    environmentId: Id,
    projectId: Schema.NullOr(Id),
    threadId: Schema.NullOr(Id),
  }),
  config: Schema.Struct({
    environment: Schema.Struct({ environmentId: Id }),
    featurePlugins: Schema.Array(ServerFeaturePlugin).check(Schema.isMaxLength(64)),
  }),
  canRead: Schema.Boolean,
  canReadFiles: Schema.Boolean,
  canOperate: Schema.Boolean,
});
export type FeatureBridgeContext = typeof FeatureBridgeContext.Type;

export const FeatureInvokeParams = Schema.Struct({
  identity: Schema.Struct({ pluginId: Id, releaseId: Id, hostApiVersion: Id }),
  operation: Schema.Struct({
    ...FeatureOperationDeclaration.fields,
    access: Schema.Literals(["read", "command"]),
    requiresCheckout: Schema.optionalKey(Schema.Boolean),
  }),
  input: Schema.Unknown,
  scope: PluginInvocationScope,
  deadlineMs: Schema.optionalKey(Schema.Int),
});
export type FeatureInvokeParams = typeof FeatureInvokeParams.Type;

type Owner = FeatureBridgeContext["owner"];

/** Whether a client bound to `owner` may name `scope`. A panel reaches its project, not others. */
export function ownsFeatureScope(owner: Owner, scope: FeatureInvocationScope): boolean {
  if (scope.environmentId !== owner.environmentId) return false;
  if ("type" in scope && scope.type === "environment")
    return !("projectId" in scope) && !("threadId" in scope);
  const sameProject =
    owner.projectId !== null && "projectId" in scope && scope.projectId === owner.projectId;
  if ("type" in scope && scope.type === "project") return sameProject && !("threadId" in scope);
  return (
    sameProject &&
    owner.threadId !== null &&
    "threadId" in scope &&
    scope.threadId === owner.threadId &&
    (!("type" in scope) || scope.type === undefined || scope.type === "thread")
  );
}

/** A read's availability, as the web host's feature client answers it. */
export function featureBridgeAvailability(
  context: FeatureBridgeContext,
  identity: FeaturePluginIdentity,
  operation: Pick<FeatureInvokeParams["operation"], "localId" | "version" | "scope" | "access"> & {
    readonly requiresCheckout?: boolean | undefined;
  },
  scope: FeatureInvocationScope,
) {
  if (!ownsFeatureScope(context.owner, scope))
    return { available: false as const, code: "invalid-scope" as const };
  if (!context.canRead || (operation.requiresCheckout === true && !context.canReadFiles))
    return { available: false as const, code: "forbidden" as const };
  return resolveFeatureOperation(
    context.config as Parameters<typeof resolveFeatureOperation>[0],
    identity,
    {
      localId: operation.localId,
      version: operation.version,
      scope: operation.scope,
      access: "read",
    },
    scope,
  );
}

/**
 * The host's answer to `feature.invoke`: the page's claim is checked against the host's current
 * context, then the read runs with the expected generation, so a reloaded release refuses it.
 */
export async function answerFeatureInvoke(
  context: FeatureBridgeContext | null,
  params: FeatureInvokeParams,
  signal: AbortSignal,
  invoke: (
    params: FeatureInvokeParams,
    generation: string,
    signal: AbortSignal,
  ) => Promise<FeatureResult<unknown, unknown>>,
): Promise<FeatureResult<unknown, unknown>> {
  if (context === null || signal.aborted) return { ok: false, code: "cancelled", retryable: false };
  const available = featureBridgeAvailability(
    context,
    params.identity,
    params.operation,
    params.scope,
  );
  if (!available.available) return { ok: false, code: available.code, retryable: false };
  return invoke(params, available.generation, signal);
}

/**
 * Runs a bridged read on the client's own connection: the wire input and output pass through
 * unchanged, and the page decodes them with the plugin's own schemas.
 */
export function createFeatureBridgeInvoker<R, E>(input: {
  readonly connectionAtomRuntime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly requestId: () => string;
}) {
  return async (
    params: FeatureInvokeParams,
    generation: string,
    signal: AbortSignal,
  ): Promise<FeatureResult<unknown, unknown>> => {
    const environmentId = EnvironmentId.make(params.scope.environmentId);
    const operation = {
      localId: params.operation.localId,
      version: params.operation.version,
      scope: params.operation.scope,
      access: "read" as const,
      input: Schema.Unknown,
      output: Schema.Unknown,
      error: Schema.Unknown,
    };
    const result = await Effect.runPromiseExit(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          registry.run(
            environmentId,
            invokeFeatureOperation(params.identity, operation, params.input, {
              scope: params.scope,
              requestId: input.requestId(),
              expectedGeneration: generation,
              ...(params.deadlineMs === undefined ? {} : { deadlineMs: params.deadlineMs }),
            }),
          ),
        ),
        withEnvironmentRpcPermissions(input.connectionAtomRuntime, input.registry),
        provideAtomRuntime(input.registry, input.connectionAtomRuntime),
      ),
      { signal },
    );
    if (signal.aborted) return { ok: false, code: "cancelled", retryable: false };
    return Exit.isSuccess(result)
      ? result.value
      : { ok: false, code: "unavailable", retryable: true };
  };
}

/** The context a host gives a runtime page: only admitted releases, the owner and current grants. */
export function featureBridgeContext(input: {
  readonly owner: FeatureBridgeContext["owner"];
  readonly config: Pick<ServerConfig, "environment" | "featurePlugins"> | null | undefined;
  readonly admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>;
  readonly canRead: boolean;
  readonly canReadFiles: boolean;
}): FeatureBridgeContext | undefined {
  const { config } = input;
  if (!config || config.environment.environmentId !== input.owner.environmentId) return undefined;
  const admitted = new Set(
    input.admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`),
  );
  return {
    owner: input.owner,
    config: {
      environment: { environmentId: config.environment.environmentId },
      featurePlugins: (config.featurePlugins ?? []).filter(({ pluginId, releaseId }) =>
        admitted.has(`${pluginId}@${releaseId}`),
      ),
    },
    canRead: input.canRead,
    canReadFiles: input.canReadFiles,
    // Commands do not cross the bridge yet, so the page never offers them.
    canOperate: false,
  };
}

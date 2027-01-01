import {
  FeatureOperationDeclaration,
  PluginInvocationScope,
  PluginOperationScope,
  PluginReadScope,
  PluginSubscriptionDeclaration,
  ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type {
  FeatureAvailability,
  FeatureCommandResult,
  FeatureInvocationScope,
  FeatureReadScope,
  FeatureResult,
  FeatureScope,
  FeatureSubscriptionResult,
} from "@t3tools/plugin-api/feature-client";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import * as EnvironmentRegistry from "../connection/registry.ts";
import type * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  createFeatureCommandTransport,
  executeFeatureCommand,
  resolveFeatureCommand,
} from "../rpc/featureCommands.ts";
import { invokeFeatureOperation, resolveFeatureOperation } from "../rpc/featureOperations.ts";
import {
  followEnvironmentWatch,
  resolveFeatureSubscription,
  resolveProjectCollectionWatch,
  watchFeatureSubscription,
  watchProjectCollection,
} from "../rpc/featureSubscriptions.ts";
import { provideAtomRuntime, withEnvironmentRpcPermissions } from "../state/runtime.ts";
import { watchRevoked } from "./featureBridgeRules.ts";
import { ownsFeatureReadScope, ownsFeatureScope, ownsFeatureThread } from "./featureScopeRules.ts";
import type { PluginRuntimeHandlers } from "./host.ts";

export { ownsFeatureReadScope, ownsFeatureScope, ownsFeatureThread };

const Id = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));
/**
 * An environment, project, thread or item id as the host allocates it. Hosts set no length limit: a
 * delegated thread's ids carry its parent's, percent-encoded again at each level, so they pass 256
 * characters in ordinary use.
 */
export const HostId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096));
/** Several host ids joined into one key, such as an activity id or a thread's draft key. */
export const HostIds = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(16_384));
const Identity = Schema.Struct({ pluginId: Id, releaseId: Id, hostApiVersion: Id });
const Cursor = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048));

/**
 * What a runtime page needs to answer a plugin's availability questions without a round trip:
 * the owner its client is bound to, the admitted releases' declarations and the session's grants.
 * The host checks every call again against its own current state.
 */
export const FeatureBridgeContext = Schema.Struct({
  owner: Schema.Struct({
    environmentId: HostId,
    projectId: Schema.NullOr(HostId),
    threadId: Schema.NullOr(HostId),
  }),
  config: Schema.Struct({
    environment: Schema.Struct({ environmentId: HostId }),
    featurePlugins: Schema.Array(ServerFeaturePlugin).check(Schema.isMaxLength(64)),
  }),
  canRead: Schema.Boolean,
  canReadFiles: Schema.Boolean,
  canOperate: Schema.Boolean,
});
export type FeatureBridgeContext = typeof FeatureBridgeContext.Type;

export const FeatureInvokeParams = Schema.Struct({
  identity: Identity,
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

/** A plugin domain command, as the web feature client sends it. The page encodes `input`. */
export const FeatureCommandParams = Schema.Struct({
  identity: Identity,
  domainId: Id,
  command: Schema.Struct({
    localId: Id,
    version: Id,
    scope: Schema.optionalKey(Schema.Literals(["project", "environment"])),
  }),
  input: Schema.Unknown,
  scope: PluginInvocationScope,
  commandId: Id,
  confirmed: Schema.optionalKey(Schema.Literal(true)),
  expectedRevision: Schema.optionalKey(Schema.Int),
  deadlineMs: Schema.optionalKey(Schema.Int),
});
export type FeatureCommandParams = typeof FeatureCommandParams.Type;

/** A live domain subscription in one thread. Frames cross the bridge as `feed` messages. */
export const FeatureWatchParams = Schema.Struct({
  identity: Identity,
  subscription: PluginSubscriptionDeclaration,
  scope: PluginOperationScope,
  cursor: Schema.optionalKey(Cursor),
});
export type FeatureWatchParams = typeof FeatureWatchParams.Type;

/** A declared project collection, watched in a project or thread. */
export const FeatureCollectionWatchParams = Schema.Struct({
  identity: Identity,
  collectionId: Id,
  scope: PluginReadScope,
  cursor: Schema.optionalKey(Cursor),
});
export type FeatureCollectionWatchParams = typeof FeatureCollectionWatchParams.Type;

type Config = Parameters<typeof resolveFeatureOperation>[0];
type Unavailable = Extract<FeatureAvailability, { readonly available: false }>;
type Selection = { readonly available: true; readonly generation: string } | Unavailable;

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

/** A command's availability, as the web host's feature client answers it. */
export function featureBridgeCommandAvailability(
  context: FeatureBridgeContext,
  identity: FeaturePluginIdentity,
  domainId: string,
  command: FeatureCommandParams["command"],
  scope: FeatureInvocationScope,
): Selection {
  const scopeType = ("type" in scope && scope.type) || "thread";
  if (!ownsFeatureScope(context.owner, scope) || scopeType !== (command.scope ?? "thread"))
    return { available: false, code: "invalid-scope" };
  if (!context.canOperate) return { available: false, code: "forbidden" };
  return resolveFeatureCommand(context.config as Config, identity, domainId, command, scope);
}

/** A live subscription's availability: only the owner's own thread, with the read grant. */
export function featureBridgeSubscriptionAvailability(
  context: FeatureBridgeContext,
  identity: FeaturePluginIdentity,
  subscription: FeatureWatchParams["subscription"],
  scope: FeatureScope,
): Selection {
  if (!ownsFeatureThread(context.owner, scope)) return { available: false, code: "invalid-scope" };
  if (!context.canRead) return { available: false, code: "forbidden" };
  return resolveFeatureSubscription(context.config as Config, identity, subscription, scope);
}

/** A project collection watch's availability: the owner's project or thread, with the read grant. */
export function featureBridgeCollectionAvailability(
  context: FeatureBridgeContext,
  identity: FeaturePluginIdentity,
  collectionId: string,
  scope: FeatureReadScope,
): Selection {
  if (!ownsFeatureReadScope(context.owner, scope))
    return { available: false, code: "invalid-scope" };
  if (!context.canRead) return { available: false, code: "forbidden" };
  return resolveProjectCollectionWatch(context.config as Config, identity, collectionId, scope);
}

/**
 * The host's answer to `feature.command`. Scope and grant refusals stop here; a release the host
 * no longer runs may still look up an earlier receipt, which the server alone can answer.
 */
export async function answerFeatureCommand(
  context: FeatureBridgeContext | null,
  params: FeatureCommandParams,
  signal: AbortSignal,
  execute: (
    params: FeatureCommandParams,
    generation: string | null,
    signal: AbortSignal,
  ) => Promise<FeatureCommandResult<unknown, unknown>>,
): Promise<FeatureCommandResult<unknown, unknown>> {
  const failure = (code: "cancelled" | "invalid-scope" | "forbidden") => ({
    ok: false as const,
    commandId: params.commandId,
    code,
    retryable: false,
    uncertain: false,
  });
  if (context === null || signal.aborted) return failure("cancelled");
  const selected = featureBridgeCommandAvailability(
    context,
    params.identity,
    params.domainId,
    params.command,
    params.scope,
  );
  if (!selected.available && (selected.code === "invalid-scope" || selected.code === "forbidden"))
    return failure(selected.code);
  return execute(params, selected.available ? selected.generation : null, signal);
}

/** Sends one frame to the page and resolves once the page has applied it. */
export type FeatureBridgeFeed = (update: unknown) => Promise<void>;

/**
 * Runs a watch while the host still admits it. The release and grants are checked again before
 * every frame and on each context change: a withdrawn or replaced release, or a lost grant, ends
 * the watch with the reason, and no later frame reaches the page.
 */
async function superviseWatch(input: {
  readonly context: () => FeatureBridgeContext | null;
  readonly changes: ((listener: () => void) => () => void) | undefined;
  readonly check: (context: FeatureBridgeContext) => Selection;
  readonly signal: AbortSignal;
  readonly feed: FeatureBridgeFeed;
  readonly run: (
    signal: AbortSignal,
    onUpdate: (update: unknown) => Promise<void>,
  ) => Promise<FeatureSubscriptionResult>;
}): Promise<FeatureSubscriptionResult> {
  const stopped = (code: Unavailable["code"] | "cancelled") => ({
    ok: false as const,
    code,
    retryable: code === "unavailable",
  });
  const initial = input.context();
  if (initial === null || input.signal.aborted) return stopped("cancelled");
  const first = input.check(initial);
  if (!first.available) return stopped(first.code);
  const watch = new AbortController();
  const abort = () => watch.abort();
  input.signal.addEventListener("abort", abort, { once: true });
  let revoked: Unavailable["code"] | null = null;
  const admitted = () => {
    if (revoked !== null || watch.signal.aborted) return false;
    const current = input.context();
    revoked = watchRevoked(first.generation, current === null ? null : input.check(current));
    if (revoked === null) return true;
    watch.abort();
    return false;
  };
  const unsubscribe = input.changes?.(() => void admitted());
  try {
    const result = await input.run(watch.signal, async (update) => {
      if (admitted()) await input.feed(update);
    });
    if (revoked !== null) return stopped(revoked);
    return input.signal.aborted ? stopped("cancelled") : result;
  } finally {
    unsubscribe?.();
    input.signal.removeEventListener("abort", abort);
  }
}

/** The host's answer to `feature.watch`. Settles only when the watch ends. */
export function answerFeatureWatch(input: {
  readonly context: () => FeatureBridgeContext | null;
  readonly changes?: (listener: () => void) => () => void;
  readonly params: FeatureWatchParams;
  readonly signal: AbortSignal;
  readonly feed: FeatureBridgeFeed;
  readonly watch: FeatureBridgeRunners["watch"];
}): Promise<FeatureSubscriptionResult> {
  const { params } = input;
  return superviseWatch({
    context: input.context,
    changes: input.changes,
    check: (context) =>
      featureBridgeSubscriptionAvailability(
        context,
        params.identity,
        params.subscription,
        params.scope,
      ),
    signal: input.signal,
    feed: input.feed,
    run: (signal, onUpdate) => input.watch(params, signal, onUpdate),
  });
}

/** The host's answer to `feature.watchProjectCollection`. Settles only when the watch ends. */
export function answerProjectCollectionWatch(input: {
  readonly context: () => FeatureBridgeContext | null;
  readonly changes?: (listener: () => void) => () => void;
  readonly params: FeatureCollectionWatchParams;
  readonly signal: AbortSignal;
  readonly feed: FeatureBridgeFeed;
  readonly watch: FeatureBridgeRunners["watchProjectCollection"];
}): Promise<FeatureSubscriptionResult> {
  const { params } = input;
  return superviseWatch({
    context: input.context,
    changes: input.changes,
    check: (context) =>
      featureBridgeCollectionAvailability(
        context,
        params.identity,
        params.collectionId,
        params.scope,
      ),
    signal: input.signal,
    feed: input.feed,
    run: (signal, onUpdate) => input.watch(params, signal, onUpdate),
  });
}

export interface FeatureBridgeRunners {
  readonly command: (
    params: FeatureCommandParams,
    generation: string | null,
    signal: AbortSignal,
  ) => Promise<FeatureCommandResult<unknown, unknown>>;
  readonly watch: (
    params: FeatureWatchParams,
    signal: AbortSignal,
    onUpdate: (update: unknown) => Promise<void>,
  ) => Promise<FeatureSubscriptionResult>;
  readonly watchProjectCollection: (
    params: FeatureCollectionWatchParams,
    signal: AbortSignal,
    onUpdate: (update: unknown) => Promise<void>,
  ) => Promise<FeatureSubscriptionResult>;
}

/**
 * Runs bridged commands and watches on the client's own connection, through the same executors as
 * the web feature client. Wire values pass through unchanged; the page decodes them with the
 * plugin's own schemas.
 */
export function createFeatureBridgeRunners<R, E>(input: {
  readonly connectionAtomRuntime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly requestId: () => string;
}): FeatureBridgeRunners {
  const transport = createFeatureCommandTransport(input.connectionAtomRuntime);
  const run = <A>(
    environmentId: string,
    effect: Effect.Effect<A, never, EnvironmentSupervisor.EnvironmentSupervisor>,
    signal: AbortSignal,
  ) =>
    Effect.runPromiseExit(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.run(EnvironmentId.make(environmentId), effect)),
        provideAtomRuntime(input.registry, input.connectionAtomRuntime),
      ),
      { signal },
    );
  // A watch outlives the supervisor it started on, so it follows the environment's current one.
  const follow = <Options extends Parameters<typeof followEnvironmentWatch>[1]>(
    environmentId: string,
    options: Options,
    watch: (
      options: Options,
    ) => Effect.Effect<
      FeatureSubscriptionResult,
      never,
      EnvironmentSupervisor.EnvironmentSupervisor
    >,
    signal: AbortSignal,
  ) =>
    Effect.runPromiseExit(
      followEnvironmentWatch(EnvironmentId.make(environmentId), options, watch).pipe(
        provideAtomRuntime(input.registry, input.connectionAtomRuntime),
      ),
      { signal },
    );
  const watched = (
    exit: Exit.Exit<FeatureSubscriptionResult, unknown>,
    signal: AbortSignal,
  ): FeatureSubscriptionResult =>
    signal.aborted
      ? { ok: false, code: "cancelled", retryable: false }
      : Exit.isSuccess(exit)
        ? exit.value
        : { ok: false, code: "unavailable", retryable: true };
  return {
    command: async (params, generation, signal) => {
      const environmentId = EnvironmentId.make(params.scope.environmentId);
      const definition = {
        ...params.command,
        input: Schema.Unknown,
        output: Schema.Unknown,
        error: Schema.Unknown,
      };
      const exit = await run(
        environmentId,
        executeFeatureCommand(params.identity, params.domainId, definition, params.input, {
          scope: params.scope,
          commandId: params.commandId,
          requestId: input.requestId(),
          expectedGeneration: generation,
          send: (expectedSession, payload) =>
            transport.run(input.registry, {
              environmentId,
              input: { ...payload, expectedSession },
            }),
          ...(params.confirmed && { confirmed: params.confirmed }),
          ...(params.expectedRevision === undefined
            ? {}
            : { expectedRevision: params.expectedRevision }),
          ...(params.deadlineMs === undefined ? {} : { deadlineMs: params.deadlineMs }),
        }),
        signal,
      );
      if (!signal.aborted && Exit.isSuccess(exit)) return exit.value;
      return {
        ok: false,
        commandId: params.commandId,
        code: signal.aborted ? "cancelled" : "unavailable",
        retryable: true,
        uncertain: true,
      };
    },
    watch: async (params, signal, onUpdate) =>
      watched(
        await follow(
          params.scope.environmentId,
          {
            scope: params.scope,
            ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
            createRequestId: input.requestId,
            onUpdate: (update: unknown) => onUpdate(update),
          },
          (options) =>
            watchFeatureSubscription(
              params.identity,
              { ...params.subscription, state: Schema.Unknown },
              options,
            ),
          signal,
        ),
        signal,
      ),
    watchProjectCollection: async (params, signal, onUpdate) =>
      watched(
        await follow(
          params.scope.environmentId,
          {
            scope: params.scope,
            ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
            createRequestId: input.requestId,
            onUpdate: (update: unknown) => onUpdate(update),
          },
          (options) => watchProjectCollection(params.identity, params.collectionId, options),
          signal,
        ),
        signal,
      ),
  };
}

/**
 * Every feature method a client answers for a mounted page. `context` is read again for each call
 * and each watch frame, so a call never runs on a release or grant the host has since withdrawn;
 * `changes` lets a quiet watch end as soon as that happens.
 */
export function featureBridgeHandlers(input: {
  readonly context: () => FeatureBridgeContext | null;
  readonly changes?: (listener: () => void) => () => void;
  readonly invoke: Parameters<typeof answerFeatureInvoke>[3];
  readonly runners: FeatureBridgeRunners;
}): Pick<
  PluginRuntimeHandlers,
  "feature.invoke" | "feature.command" | "feature.watch" | "feature.watchProjectCollection"
> {
  const { context, changes, runners } = input;
  return {
    "feature.invoke": (params, signal) =>
      answerFeatureInvoke(context(), params, signal, input.invoke),
    "feature.command": (params, signal) =>
      answerFeatureCommand(context(), params, signal, runners.command),
    "feature.watch": (params, signal, feed) =>
      answerFeatureWatch({
        context,
        ...(changes ? { changes } : {}),
        params,
        signal,
        feed,
        watch: runners.watch,
      }),
    "feature.watchProjectCollection": (params, signal, feed) =>
      answerProjectCollectionWatch({
        context,
        ...(changes ? { changes } : {}),
        params,
        signal,
        feed,
        watch: runners.watchProjectCollection,
      }),
  };
}

/** The context a host gives a runtime page: only admitted releases, the owner and current grants. */
export function featureBridgeContext(input: {
  readonly owner: FeatureBridgeContext["owner"];
  readonly config: Pick<ServerConfig, "environment" | "featurePlugins"> | null | undefined;
  readonly admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>;
  readonly canRead: boolean;
  readonly canReadFiles: boolean;
  /** Pass the operate grant only from a host that answers `feature.command`. */
  readonly canOperate?: boolean;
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
    canOperate: input.canOperate ?? false,
  };
}

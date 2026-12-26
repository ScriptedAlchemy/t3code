import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PluginOperationDeclaration,
  PluginOperationJson,
  PluginOperationResult,
} from "@t3tools/contracts/plugins";
import { FeatureDomainReadError } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import { stableId } from "../../../plugins/DomainPlanner.ts";
import type {
  FeaturePeerAccess,
  FeatureToolBinding,
} from "../../../plugins/FeatureToolDispatch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { assertLiveCaller, readCaller } from "../../threadAccess.ts";

const decodeTarget = Schema.decodeUnknownEffect(
  Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    toolId: PluginOperationDeclaration.fields.localId,
    input: PluginOperationJson,
  }),
  { onExcessProperty: "error" },
);
const decodeResult = Schema.decodeUnknownEffect(PluginOperationResult);

/**
 * A release and its operation must agree at both ends. Activation generations are host-local.
 */
export const peerOperation = (binding: FeatureToolBinding) =>
  binding.declaration.access === "read" &&
  binding.declaration.resultMedia === undefined &&
  binding.declaration.linkedEnvironments === true
    ? stableId(
        binding.pluginId,
        binding.releaseId,
        binding.hostApiVersion,
        binding.declaration.localId,
        binding.declaration.operationId,
        binding.version,
      )
    : undefined;

export interface PeerTarget {
  readonly binding: FeatureToolBinding;
  readonly tool: Tool.Any;
  readonly operation: string;
}

export interface BoundPeerReads {
  readonly peer: Extract<FeaturePeerAccess, { readonly mode: "outgoing" }>;
  readonly forward: (
    request: unknown,
    projectId?: ProjectId,
  ) => Effect.Effect<PluginOperationResult, FeatureDomainReadError>;
  /** Ends the reads with the invocation that received them; later calls are unavailable. */
  readonly close: Effect.Effect<void>;
}

/**
 * Lends a local feature read one hop of linked reads, for the active run of the calling thread
 * only. Clients, linked callers, other threads and stale runs get none. Each read rechecks the
 * caller, the link and the binding before and after it travels, and never falls back to a local
 * read. A linked environment receives the call as an incoming read, which has no peer access.
 */
export const bindPeerReads = Effect.fn("FeatureMcpTool.bindPeerReads")(function* (
  source: FeatureToolBinding,
  threadId: ThreadId,
  targets: ReadonlyArray<PeerTarget>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (
    scope.client !== undefined ||
    scope.thread?.threadId !== threadId ||
    scope.linkedEnvironments === false ||
    source.declaration.access !== "read" ||
    source.declaration.resultMedia !== undefined
  )
    return undefined;
  const owned = targets.filter(
    ({ binding }) =>
      binding.pluginId === source.pluginId &&
      binding.releaseId === source.releaseId &&
      binding.generation === source.generation,
  );
  if (owned.length === 0) return undefined;
  const forwarding = Option.getOrUndefined(
    yield* Effect.serviceOption(PeerForwarding.PeerForwarding),
  );
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));
  if (forwarding === undefined || links === undefined) return undefined;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const unavailable = new FeatureDomainReadError({ reason: "unavailable" });
  let open = true;
  const live = Effect.gen(function* () {
    if (!open || (scope.isSessionCurrent && !(yield* scope.isSessionCurrent)))
      return yield* unavailable;
    const caller = yield* readCaller();
    yield* assertLiveCaller(caller);
    if (
      !open ||
      caller.caller === undefined ||
      callerLinkOrigin(caller) !== undefined ||
      !source.isCurrent() ||
      links.disabled !== undefined
    )
      return yield* unavailable;
    return caller.caller;
  }).pipe(
    Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );
  const initial = yield* live.pipe(Effect.orElseSucceed(() => undefined));
  if (initial === undefined || initial.activeRunId === null || initial.id !== threadId)
    return undefined;
  // The same turn of the same thread, in the same project and modes, for every read.
  const authorize = Effect.gen(function* () {
    const caller = yield* live;
    if (
      caller.id !== threadId ||
      caller.projectId !== initial.projectId ||
      caller.activeRunId !== initial.activeRunId ||
      caller.runtimeMode !== initial.runtimeMode ||
      caller.interactionMode !== initial.interactionMode
    )
      return yield* unavailable;
  });
  const forward: BoundPeerReads["forward"] = Effect.fn("FeatureMcpTool.forward")(
    function* (request, projectId) {
      const { environmentId, threadId: destination, toolId, input } = yield* decodeTarget(request);
      const target = owned.find(({ binding }) => binding.declaration.localId === toolId);
      if (target === undefined || environmentId === scope.environmentId) return yield* unavailable;
      const check = Effect.gen(function* () {
        yield* authorize;
        const pairing = yield* links.currentPairing(environmentId);
        if (!open || !target.binding.isCurrent() || !pairing) return yield* unavailable;
        return pairing;
      });
      const pairing = yield* check;
      const result = yield* forwarding.call(
        scope,
        target.tool,
        environmentId,
        {
          environmentId,
          threadId: destination,
          ...(projectId === undefined ? {} : { projectId }),
          peerOperation: target.operation,
          input,
        },
        (resolved) =>
          resolved === pairing
            ? check.pipe(
                Effect.map((current) => current === pairing),
                Effect.orElseSucceed(() => false),
              )
            : Effect.succeed(false),
      );
      const decoded = yield* decodeResult(result);
      if (pairing !== (yield* check)) return yield* unavailable;
      return decoded;
    },
    Effect.timeout(PLUGIN_OPERATION_DEFAULT_DEADLINE_MS),
    Effect.mapError(() => unavailable),
  );
  const reads: BoundPeerReads["peer"]["reads"] = {
    listPeers: Effect.fn("FeatureInvocation.listPeers")(
      function* () {
        yield* authorize;
        const names = yield* links.names;
        yield* authorize;
        return names
          .filter(({ environmentId }) => environmentId !== scope.environmentId)
          .map(({ environmentId, label }) => ({ environmentId, label }));
      },
      Effect.mapError(() => unavailable),
    ),
    readPeer: (request) => forward(request).pipe(Effect.map(({ value }) => value)),
  };
  return {
    forward,
    peer: { mode: "outgoing", projectId: initial.projectId, reads },
    close: Effect.sync(() => {
      open = false;
    }),
  } satisfies BoundPeerReads;
});

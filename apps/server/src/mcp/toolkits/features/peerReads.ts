import { EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PluginOperationDeclaration,
  PluginOperationError,
  PluginOperationJson,
  PluginOperationResult,
} from "@t3tools/contracts/plugins";
import {
  FeatureDomainReadError,
  type FeaturePeerFailure,
} from "@t3tools/plugin-api/feature-server";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import { isPeerTransportFailure } from "../../../peer/PeerMcpClient.ts";
import { stableId } from "../../../plugins/DomainPlanner.ts";
import type {
  FeaturePeerAccess,
  FeatureToolBinding,
} from "../../../plugins/FeatureToolDispatch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { assertLiveCaller, readCaller } from "../../threadAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import { lendsPeerReads } from "./peerReadRules.ts";

const decodeTarget = Schema.decodeUnknownEffect(
  Schema.Struct({
    environmentId: EnvironmentId,
    threadId: Schema.optionalKey(ThreadId),
    toolId: PluginOperationDeclaration.fields.localId,
    input: PluginOperationJson,
  }),
  { onExcessProperty: "error" },
);
const decodeResult = Schema.decodeUnknownEffect(PluginOperationResult);
const decodeRemoteError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.TaggedStruct("PluginOperationError", { code: PluginOperationError.fields.code }),
  ),
);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const isReadError = Schema.is(FeatureDomainReadError);

/** Ends before the calling operation's own deadline, so the plugin hears why and can still answer. */
const PEER_READ_TIMEOUT_MS = PLUGIN_OPERATION_DEFAULT_DEADLINE_MS - 2_000;

/**
 * A link ended there is refused before its tools are looked up, so only a link that may list them
 * learns `not-enabled` or `other-version`, and a tool hidden from links answers as an absent one.
 * Those two texts come from the linked machine's MCP server, which may be an older T3 Code.
 */
export const peerFailureOf = (
  error: unknown,
  read: { readonly tool: string; readonly threadId: ThreadId | undefined; readonly sent: boolean },
): FeaturePeerFailure | undefined => {
  if (Cause.isTimeoutError(error)) return read.sent ? "timed-out" : "unreachable";
  if (!isMcpFailure(error)) return undefined;
  if (isPeerTransportFailure(error)) return "unreachable";
  if (error.code === "capability_denied") return "refused";
  // Which of the two codes carries these texts depends on the MCP version spoken there.
  if (error.message === `Tool '${read.tool}' not found`) return "not-enabled";
  if (error.message.startsWith(`Invalid parameters for tool '${read.tool}'`))
    return error.message.includes('["peerOperation"]') ? "other-version" : undefined;
  if (ToolFailures.orchestrationStage(error) !== "peer_refusal") return undefined;
  const remote = Option.getOrUndefined(decodeRemoteError(error.message));
  switch (remote?.code) {
    case undefined:
    case "forbidden":
      return "refused";
    case "invalid-scope":
      return read.threadId === undefined ? undefined : "thread-not-found";
    case "deadline":
      return "timed-out";
    case "incompatible":
      return "other-version";
    default:
      return undefined;
  }
};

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
 * only. Each read rechecks the caller, link and binding before and after it travels, and never
 * falls back to a local read. `peerReadRules.ts` states who may read what.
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
      !lendsPeerReads({
        fromLink: callerLinkOrigin(caller) !== undefined,
        inRunningTurn: caller.caller.activeRunId !== null,
        linksOn: links.disabled === undefined,
      }) ||
      !source.isCurrent()
    )
      return yield* unavailable;
    return caller.caller;
  }).pipe(
    Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );
  const initial = yield* live.pipe(Effect.orElseSucceed(() => undefined));
  if (initial === undefined || initial.id !== threadId) return undefined;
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
      const inEnvironment = target?.binding.scope === "environment";
      if (
        target === undefined ||
        environmentId === scope.environmentId ||
        inEnvironment !== (destination === undefined)
      )
        return yield* unavailable;
      const check = Effect.gen(function* () {
        yield* authorize;
        const pairing = yield* links.currentPairing(environmentId);
        if (!open || !target.binding.isCurrent()) return yield* unavailable;
        if (pairing) return pairing;
        const link = yield* links.get(environmentId);
        const now = yield* DateTime.now;
        return yield* Option.exists(link, ({ expiresAt }) =>
          DateTime.isLessThanOrEqualTo(expiresAt, now),
        )
          ? new FeatureDomainReadError({ reason: "unavailable", peerFailure: "expired" })
          : unavailable;
      });
      const pairing = yield* check;
      let sent = false;
      return yield* Effect.gen(function* () {
        const result = yield* forwarding.call(
          scope,
          target.tool,
          environmentId,
          {
            environmentId,
            ...(destination === undefined ? {} : { threadId: destination }),
            ...(projectId === undefined ? {} : { projectId }),
            peerOperation: target.operation,
            input,
          },
          (resolved) =>
            resolved === pairing
              ? check.pipe(
                  Effect.map((current) => (sent = current === pairing)),
                  Effect.orElseSucceed(() => false),
                )
              : Effect.succeed(false),
        );
        const decoded = yield* decodeResult(result);
        if (pairing !== (yield* check)) return yield* unavailable;
        return decoded;
      }).pipe(
        Effect.timeout(PEER_READ_TIMEOUT_MS),
        Effect.mapError((error) => {
          if (isReadError(error)) return error;
          const peerFailure = peerFailureOf(error, {
            tool: target.tool.name,
            threadId: destination,
            sent,
          });
          return peerFailure === undefined
            ? unavailable
            : new FeatureDomainReadError({ reason: "unavailable", peerFailure });
        }),
      );
    },
    Effect.mapError((error) => (isReadError(error) ? error : unavailable)),
  );
  const reads: BoundPeerReads["peer"]["reads"] = {
    listPeers: Effect.fn("FeatureInvocation.listPeers")(
      function* () {
        yield* authorize;
        const peers = yield* links.list;
        yield* authorize;
        return peers
          .filter(({ environmentId }) => environmentId !== scope.environmentId)
          .map(({ environmentId, label, status, access }) => ({
            environmentId,
            label,
            status,
            access,
          }));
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

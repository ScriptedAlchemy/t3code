import {
  EnvironmentId,
  PluginOperationDeclaration,
  PluginOperationJson,
  PluginOperationResult,
  ThreadId,
} from "@t3tools/contracts";
import { FeatureDomainReadError, type FeatureInvocation } from "@t3tools/plugin-api/feature-server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import { stableId } from "../../../plugins/DomainPlanner.ts";
import type { FeatureToolBinding } from "../../../plugins/FeatureRuntime.ts";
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

export const peerOperation = (binding: FeatureToolBinding) =>
  binding.declaration.linkedEnvironments === true
    ? stableId(
        binding.pluginId,
        binding.declaration.localId,
        binding.declaration.operationId,
        binding.version,
      )
    : undefined;

export const bindPeerReads = Effect.fn("FeatureMcpTool.bindPeerReads")(function* (
  source: FeatureToolBinding,
  threadId: ThreadId,
  targets: ReadonlyArray<{
    readonly binding: FeatureToolBinding;
    readonly tool: Tool.Any;
    readonly operation: string;
  }>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (
    scope.client !== undefined ||
    scope.thread?.threadId !== threadId ||
    scope.linkedEnvironments === false ||
    source.declaration.access !== "read" ||
    source.declaration.resultMedia !== undefined
  )
    return;
  const owned = targets.filter(
    ({ binding }) =>
      binding.pluginId === source.pluginId && binding.generation === source.generation,
  );
  if (owned.length === 0) return;
  const forwarding = Option.getOrUndefined(
    yield* Effect.serviceOption(PeerForwarding.PeerForwarding),
  );
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));
  if (!forwarding || !links) return;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const unavailable = new FeatureDomainReadError({ reason: "unavailable" });
  const live = Effect.gen(function* () {
    const caller = yield* readCaller();
    yield* assertLiveCaller(caller);
    if (
      !caller.caller ||
      callerLinkOrigin(caller) ||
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
  if (!initial || initial.activeRunId === null || initial.id !== threadId) return;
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
  const reads: Required<Pick<FeatureInvocation["Service"], "listPeers" | "readPeer">> = {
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
    readPeer: Effect.fn("FeatureInvocation.readPeer")(
      function* (request) {
        const {
          environmentId,
          threadId: destination,
          toolId,
          input,
        } = yield* decodeTarget(request);
        const target = owned.find(({ binding }) => binding.declaration.localId === toolId);
        if (!target || environmentId === scope.environmentId) return yield* unavailable;
        const check = Effect.gen(function* () {
          yield* authorize;
          const link = yield* links.get(environmentId);
          if (
            !target.binding.isCurrent() ||
            Option.isNone(link) ||
            DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)
          )
            return yield* unavailable;
          return link.value.linkedAt;
        });
        const linkedAt = yield* check;
        const result = yield* forwarding.call(scope, target.tool, environmentId, {
          environmentId,
          threadId: destination,
          peerOperation: target.operation,
          input,
        });
        const { value } = yield* decodeResult(result);
        if (!DateTime.Equivalence(linkedAt, yield* check)) return yield* unavailable;
        return value;
      },
      Effect.mapError(() => unavailable),
    ),
  };
  return { mode: "outgoing" as const, projectId: initial.projectId, reads };
});

import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveWorkspaceRuntimeRequest } from "@t3tools/client-runtime/state/plugin-activity";
import {
  pendingRequestFocusAtom,
  pendingRequestNavigationAtom,
} from "@t3tools/client-runtime/state/thread-requests";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  ActivityScope,
  WorkspaceActionResult,
  WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import type { RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";

export type RuntimeRequestResource = Extract<WorkspaceResource, { kind: "runtime-request" }>;

export function workspaceRuntimeRequestGeneration(
  config: ServerConfig | null,
  scope: Pick<ActivityScope, "environmentId">,
  panel: Pick<RegisteredWorkspacePanel, "pluginId" | "releaseId">,
) {
  if (config?.environment.environmentId !== scope.environmentId) return null;
  const plugins = config.featurePlugins?.filter((plugin) => plugin.pluginId === panel.pluginId);
  const plugin = plugins?.[0];
  return plugins?.length === 1 &&
    plugin?.available &&
    plugin.releaseId === panel.releaseId &&
    plugin.hostApiVersion === featureHostCompatibility.hostApiVersion
    ? (plugin.generation ?? null)
    : null;
}

const readThreadMembership = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-runtime-request:thread-membership",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
});

export function revealProjectRuntimeRequest(input: {
  readonly scope: ActivityScope;
  readonly resource: RuntimeRequestResource;
  readonly root: ScopedThreadRef;
  readonly target: ScopedThreadRef;
  readonly panel: Pick<RegisteredWorkspacePanel, "pluginId" | "releaseId">;
  readonly session: RpcSession;
  readonly generation: string;
  readonly isCurrent: () => boolean;
  readonly reveal: (
    request: NonNullable<ReturnType<typeof resolveWorkspaceRuntimeRequest>>,
  ) => WorkspaceActionResult;
  readonly signal: AbortSignal;
}) {
  const { scope, resource, root, target, signal } = input;
  const readMembership = readThreadMembership.run(appAtomRegistry, {
    environmentId: root.environmentId,
    input: { threadIds: [...new Set([root.threadId, target.threadId])] },
  });
  const belongsToProject = Effect.map(
    readMembership,
    (rows) =>
      rows[root.threadId]?.projectId === scope.projectId &&
      rows[target.threadId]?.projectId === scope.projectId,
  );
  const targetState = environmentThreadDetails.stateAtom(target);
  const holdLiveDetail = Effect.acquireRelease(
    Effect.sync(() => appAtomRegistry.mount(targetState)),
    (unmount) => Effect.sync(unmount),
  );
  const resolve = Effect.gen(function* () {
    const host = yield* input.session.initialConfig;
    if (
      workspaceRuntimeRequestGeneration(host, scope, input.panel) !== input.generation ||
      !input.isCurrent() ||
      !(yield* belongsToProject) ||
      !input.isCurrent()
    )
      return false;

    yield* holdLiveDetail;
    const loaded = yield* AtomRegistry.toStream(appAtomRegistry, targetState).pipe(
      Stream.filter(
        (state) =>
          state.status === "live" || state.status === "deleted" || Option.isSome(state.error),
      ),
      Stream.runHead,
    );
    if (
      Option.getOrUndefined(loaded)?.status !== "live" ||
      !input.isCurrent() ||
      !(yield* belongsToProject) ||
      !input.isCurrent()
    )
      return false;

    const current = appAtomRegistry.get(targetState);
    const owner = Option.getOrNull(current.data);
    if (owner?.thread.projectId !== scope.projectId || Option.isSome(current.error)) return false;
    const request = resolveWorkspaceRuntimeRequest({
      scope,
      resource,
      root: appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(root))?.projection ?? null,
      rootStatus: appAtomRegistry.get(environmentThreadDetails.statusAtom(root)),
      sourceThreadIds: [target.threadId],
      owner,
      ownerStatus: current.status,
    });
    if (request === null) return false;
    return input.reveal(request);
  });
  return Effect.runPromiseExit(Effect.scoped(resolve).pipe(Effect.timeout("5 seconds")), {
    signal,
  });
}

export function focusRuntimeRequest(input: {
  readonly target: ScopedThreadRef;
  readonly request: NonNullable<ReturnType<typeof resolveWorkspaceRuntimeRequest>>;
  readonly area: string;
  readonly document: Document;
  readonly reveal: () => void;
  readonly isAvailable: () => boolean;
  readonly onUnavailable: () => void;
}) {
  const destination = { ...input.target, requestId: input.request.id };
  // Keep the canonical owner live while its chat mounts.
  const release = appAtomRegistry.mount(environmentThreadDetails.stateAtom(input.target));
  appAtomRegistry.set(pendingRequestFocusAtom, destination);
  appAtomRegistry.set(pendingRequestNavigationAtom, destination);
  input.reveal();
  requestWorkspaceFocus(
    {
      area: input.area,
      selector: `[data-chat-thread-key="${CSS.escape(scopedThreadKey(input.target))}"] [data-runtime-request-id="${CSS.escape(input.request.id)}"]`,
      isAvailable: () =>
        appAtomRegistry.get(pendingRequestFocusAtom) === destination && input.isAvailable(),
      onSettled: (result) => {
        const current = appAtomRegistry.get(pendingRequestFocusAtom) === destination;
        // The focus deadline can pass while the exact request is still live.
        const expired = current && result === "unavailable" && !input.isAvailable();
        release();
        if (!current) return;
        if (expired) {
          appAtomRegistry.set(pendingRequestNavigationAtom, null);
          input.onUnavailable();
        }
        appAtomRegistry.set(pendingRequestFocusAtom, null);
      },
    },
    input.document,
  );
}

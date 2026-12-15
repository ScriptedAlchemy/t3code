import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { resolveWorkspaceRuntimeRequest } from "@t3tools/client-runtime/state/plugin-activity";
import {
  pendingRequestFocusAtom,
  pendingRequestNavigationAtom,
} from "@t3tools/client-runtime/state/thread-requests";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type ThreadId,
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
import { AsyncResult, AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { environmentSession } from "~/state/session";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";

export type RuntimeRequestResource = Extract<WorkspaceResource, { kind: "runtime-request" }>;

type RequestContribution = Pick<RegisteredWorkspacePanel, "pluginId" | "releaseId">;
type LiveRequest = NonNullable<ReturnType<typeof resolveWorkspaceRuntimeRequest>>;

export function readRuntimeRequestSession(environmentId: EnvironmentId) {
  return Option.getOrNull(
    AsyncResult.getOrElse(
      appAtomRegistry.get(environmentSession.transportSessionAtom(environmentId)),
      () => Option.none(),
    ),
  );
}

export function focusRuntimeRequest(input: {
  readonly target: ScopedThreadRef;
  readonly request: LiveRequest;
  readonly document: Document;
  readonly otherWindow?: boolean;
  readonly inPanel?: boolean;
  readonly open: () => void;
  readonly isAvailable: () => boolean;
  readonly onUnavailable: () => void;
}): Promise<WorkspaceActionResult> {
  const { target, request } = input;
  const destination = { ...target, requestId: request.id };
  const { promise, resolve } = Promise.withResolvers<WorkspaceActionResult>();
  // A project page can navigate before any ChatView subscribes. Keep the owner
  // and both request targets alive across that gap, including a delayed route load.
  const releaseOwner = appAtomRegistry.mount(environmentThreadDetails.stateAtom(target));
  const releaseFocus = appAtomRegistry.mount(pendingRequestFocusAtom);
  const releaseNavigation = appAtomRegistry.mount(pendingRequestNavigationAtom);
  appAtomRegistry.set(pendingRequestFocusAtom, destination);
  appAtomRegistry.set(pendingRequestNavigationAtom, destination);
  input.open();
  requestWorkspaceFocus(
    {
      area: input.inPanel ? "panel" : request.kind === "user_input" ? "composer" : "conversation",
      selector: `[data-chat-thread-key="${CSS.escape(scopedThreadKey(target))}"] [data-runtime-request-id="${CSS.escape(request.id)}"]`,
      isAvailable: () =>
        appAtomRegistry.get(pendingRequestFocusAtom) === destination && input.isAvailable(),
      onSettled: (result) => {
        const current = appAtomRegistry.get(pendingRequestFocusAtom) === destination;
        releaseOwner();
        releaseFocus();
        releaseNavigation();
        if (!current) {
          resolve({ status: "refused", reason: "inactive" });
          return;
        }
        if (
          result !== "focused" &&
          appAtomRegistry.get(pendingRequestNavigationAtom) === destination
        ) {
          appAtomRegistry.set(pendingRequestNavigationAtom, null);
        }
        appAtomRegistry.set(pendingRequestFocusAtom, null);
        if (result === "unavailable") input.onUnavailable();
        resolve(
          result === "focused"
            ? { status: "completed", ...(input.otherWindow && { returnFocus: false as const }) }
            : { status: "refused", reason: result === "unavailable" ? "unavailable" : "inactive" },
        );
      },
    },
    input.document,
  );
  return promise;
}

export function workspaceRuntimeRequestGeneration(
  config: ServerConfig | null,
  scope: Pick<ActivityScope, "environmentId">,
  entry: RequestContribution,
) {
  if (config?.environment.environmentId !== scope.environmentId) return null;
  const plugins = config.featurePlugins?.filter((plugin) => plugin.pluginId === entry.pluginId);
  const plugin = plugins?.[0];
  return plugins?.length === 1 &&
    plugin?.available &&
    plugin.releaseId === entry.releaseId &&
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
  readonly entry: RequestContribution;
  readonly sourceThreadId?: ThreadId;
  readonly session: RpcSession;
  readonly generation: string;
  readonly isCurrent: () => boolean;
  readonly reveal: (request: LiveRequest, stillPending: () => boolean) => void;
  readonly signal: AbortSignal;
}) {
  const { scope, resource, root, target, signal } = input;
  const source = input.sourceThreadId ?? root.threadId;
  const readMembership = readThreadMembership.run(appAtomRegistry, {
    environmentId: root.environmentId,
    input: { threadIds: source === target.threadId ? [source] : [source, target.threadId] },
  });
  const belongsToProject = Effect.map(
    readMembership,
    (rows) =>
      rows[source]?.projectId === scope.projectId &&
      rows[target.threadId]?.projectId === scope.projectId,
  );
  const targetState = environmentThreadDetails.stateAtom(target);
  const holdLiveDetail = Effect.acquireRelease(
    Effect.sync(() => appAtomRegistry.mount(targetState)),
    (unmount) => Effect.sync(unmount),
  );
  const readRequest = () => {
    const current = appAtomRegistry.get(targetState);
    const owner = Option.getOrNull(current.data);
    if (owner?.thread.projectId !== scope.projectId || Option.isSome(current.error)) return null;
    return resolveWorkspaceRuntimeRequest({
      scope,
      resource,
      root: appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(root))?.projection ?? null,
      rootStatus: appAtomRegistry.get(environmentThreadDetails.statusAtom(root)),
      sourceThreadIds: [target.threadId],
      owner,
      ownerStatus: current.status,
    });
  };
  const resolve = Effect.gen(function* () {
    const host = yield* input.session.initialConfig;
    if (
      workspaceRuntimeRequestGeneration(host, scope, input.entry) !== input.generation ||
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

    const request = readRequest();
    if (request === null) return false;
    input.reveal(request, () => readRequest() !== null);
    return true;
  });
  return Effect.runPromiseExit(Effect.scoped(resolve).pipe(Effect.timeout("5 seconds")), {
    signal,
  });
}

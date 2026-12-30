import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveWorkspaceRuntimeRequest } from "@t3tools/client-runtime/state/plugin-activity";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  ActivityScope,
  WorkspaceActionResult,
  WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import type { RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "~/connection/runtime";
import type { WorkspaceFocusTarget } from "~/lib/workspaceFocus";
import { selectPendingUserInput } from "~/questionAttachments";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { decideRequest } from "./requestDecision";

export type RuntimeRequestResource = Extract<WorkspaceResource, { kind: "runtime-request" }>;

type RequestContribution = Pick<RegisteredWorkspacePanel, "pluginId" | "releaseId">;
export type LiveRuntimeRequest = NonNullable<ReturnType<typeof resolveWorkspaceRuntimeRequest>>;
type LiveRequest = LiveRuntimeRequest;

export function readRuntimeRequestSession(environmentId: EnvironmentId) {
  return Option.getOrNull(
    AsyncResult.getOrElse(
      appAtomRegistry.get(environmentSession.transportSessionAtom(environmentId)),
      () => Option.none(),
    ),
  );
}
export type RuntimeRequestSession = NonNullable<ReturnType<typeof readRuntimeRequestSession>>;

/**
 * A project page has no panel: another thread's request opens in that thread's pop-out if it has
 * one, otherwise in the page's own window by route.
 */
export function pageRequestDestination(input: {
  readonly popout: Window | null | undefined;
  readonly view: Window;
}) {
  const destination = input.popout ?? input.view;
  return { window: destination, otherWindow: destination !== input.view, inPanel: false };
}

export function requestDestination(input: {
  readonly ownThread: boolean;
  readonly popout: Window | null | undefined;
  readonly view: Window;
  readonly mainWindow: Window;
}) {
  const { ownThread, popout, view, mainWindow } = input;
  const destination = ownThread ? view : (popout ?? mainWindow);
  return {
    window: destination,
    otherWindow: destination !== view,
    inPanel: !ownThread && !popout && view === mainWindow,
  };
}

type FocusResult = "focused" | "shown" | "unavailable" | "cancelled";

export type RuntimeRequestFocusController = (
  target: WorkspaceFocusTarget,
  document: Document,
  lifecycle: {
    readonly isAvailable: () => boolean;
    readonly isTyping?: (() => boolean) | undefined;
    readonly viewer: string;
    readonly onSettled: (result: FocusResult) => void;
    readonly signal?: AbortSignal;
  },
) => void;

export function focusRuntimeRequest(input: {
  readonly target: ScopedThreadRef;
  readonly request: LiveRequest;
  readonly destination: ReturnType<typeof requestDestination>;
  readonly open: () => void | boolean | Promise<void>;
  readonly focus: RuntimeRequestFocusController;
  readonly isCurrent?: () => boolean;
  readonly isAvailable: () => boolean;
  /** The user is typing where the request was made; it opens without taking focus. */
  readonly isTyping?: (() => boolean) | undefined;
  readonly onUnavailable: () => void;
  readonly signal?: AbortSignal;
}): Promise<WorkspaceActionResult> {
  const { target, request, destination, signal } = input;
  const viewer = `[data-chat-thread-key="${CSS.escape(scopedThreadKey(target))}"]`;
  const isCurrent = () => !signal?.aborted && (input.isCurrent?.() ?? true);
  return new Promise((resolve) => {
    let settled = false;
    let restoreQuestion: (() => void) | undefined;
    const settle = (result: WorkspaceActionResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (result.status !== "completed") restoreQuestion?.();
      resolve(result);
      if (result.status === "refused" && result.reason === "unavailable") input.onUnavailable();
    };
    const onAbort = () => settle({ status: "refused", reason: "inactive" });
    const isAvailable = () => !settled && isCurrent() && input.isAvailable();
    const onSettled = (result: FocusResult) => {
      if (settled) return;
      if (result === "cancelled" || !isCurrent()) {
        onAbort();
      } else if (result === "unavailable" || !input.isAvailable()) {
        settle({ status: "refused", reason: "unavailable" });
      } else {
        settle(
          destination.otherWindow || result === "shown"
            ? { status: "completed", returnFocus: false }
            : { status: "completed" },
        );
      }
    };
    const focus = (opened: void | boolean) => {
      if (opened === false || !isAvailable()) {
        onSettled("unavailable");
        return;
      }
      if (request.kind === "user_input")
        restoreQuestion = selectPendingUserInput(target, request.id);
      input.focus(
        {
          area: destination.inPanel
            ? "panel"
            : request.kind === "user_input"
              ? "composer"
              : "conversation",
          selector: `${viewer} [data-runtime-request-id="${CSS.escape(request.id)}"]`,
          reveal: true,
        },
        destination.window.document,
        {
          isAvailable,
          onSettled,
          isTyping: input.isTyping,
          viewer,
          ...(signal && { signal }),
        },
      );
    };
    try {
      if (!isCurrent()) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!isAvailable()) {
        onSettled("unavailable");
        return;
      }
      const opened = input.open();
      if (opened instanceof Promise) {
        void opened.then(focus).catch(() => settle({ status: "failed" }));
      } else {
        focus(opened);
      }
    } catch {
      settle({ status: "failed" });
    }
  });
}

export function workspaceRuntimeRequestGeneration(
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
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

/** The request in the thread's details, and what those details allow. */
export function readThreadRequest(
  state: EnvironmentThreadState,
  target: ScopedThreadRef,
  requestId: RuntimeRequestResource["requestId"],
  options: {
    readonly opened: boolean;
    /** Leave out for a child that activity follows into another project. */
    readonly projectId?: ProjectId;
  },
) {
  const owner = Option.getOrNull(state.data);
  const request =
    owner &&
    resolveWorkspaceRuntimeRequest({
      scope: { ...target, projectId: options.projectId ?? owner.thread.projectId },
      resource: { kind: "runtime-request", ...target, requestId },
      sourceThreadIds: [target.threadId],
      root: owner,
      rootStatus: "live",
      owner,
      ownerStatus: "live",
    });
  const known = owner?.runtimeRequests.find(({ id }) => id === requestId);
  const decision = decideRequest({
    thread: owner?.thread.deletedAt ? "deleted" : state.status,
    failed: Option.isSome(state.error),
    request: request ? "pending" : known && known.status !== "pending" ? "answered" : "missing",
    opened: options.opened,
  });
  return { request, decision };
}

/** The server reads and live thread detail a project-wide request lookup uses. */
const appProjectRequestIo = {
  /** How long a lookup may wait for the thread's details. */
  limit: "5 seconds" as Duration.Input,
  membership: (
    environmentId: EnvironmentId,
    threadIds: ReadonlyArray<ThreadId>,
  ): Effect.Effect<
    Readonly<Record<string, { readonly projectId: ProjectId | null } | undefined>>
  > =>
    readThreadMembership
      .run(appAtomRegistry, {
        environmentId,
        input: { threadIds: [...threadIds] },
      })
      .pipe(Effect.orElseSucceed(() => ({}))),
  holdOwner: (target: ScopedThreadRef) =>
    appAtomRegistry.mount(environmentThreadDetails.stateAtom(target)),
  owner: (target: ScopedThreadRef): EnvironmentThreadState =>
    appAtomRegistry.get(environmentThreadDetails.stateAtom(target)),
  ownerChanges: (target: ScopedThreadRef): Stream.Stream<EnvironmentThreadState> =>
    AtomRegistry.toStream(appAtomRegistry, environmentThreadDetails.stateAtom(target)),
};
export type ProjectRuntimeRequestIo = typeof appProjectRequestIo;

/**
 * Finds a pending request in a project thread the page may not have loaded: the server confirms
 * that the page thread and the owner belong to the project, the owner's live detail loads, and
 * only then is the request resolved. `reveal` runs at most once, with a check that the same
 * request is still pending.
 */
export function revealProjectRuntimeRequest(
  input: {
    readonly projectId: ProjectId;
    readonly target: ScopedThreadRef;
    readonly requestId: RuntimeRequestResource["requestId"];
    readonly entry: RequestContribution;
    readonly sourceThreadId?: ThreadId;
    /** The source thread's project when the request belongs to another one. */
    readonly sourceProjectId?: ProjectId;
    readonly session: Pick<RuntimeRequestSession, "initialConfig">;
    readonly generation: string;
    readonly isCurrent: () => boolean;
    readonly reveal: (
      request: LiveRequest,
      stillPending: () => boolean,
    ) => Promise<WorkspaceActionResult>;
    readonly signal: AbortSignal;
  },
  io: ProjectRuntimeRequestIo = appProjectRequestIo,
) {
  const { projectId, target, signal } = input;
  const source = input.sourceThreadId ?? target.threadId;
  const threadIds = source === target.threadId ? [source] : [source, target.threadId];
  const belongsToProject = Effect.map(io.membership(target.environmentId, threadIds), (rows) =>
    threadIds.every(
      (threadId) =>
        rows[threadId]?.projectId ===
        (threadId === target.threadId ? projectId : (input.sourceProjectId ?? projectId)),
    ),
  );
  const holdLiveDetail = Effect.acquireRelease(
    Effect.sync(() => io.holdOwner(target)),
    (release) => Effect.sync(release),
  );
  const read = (state: EnvironmentThreadState, opened = false) =>
    readThreadRequest(state, target, input.requestId, { projectId, opened });
  const current = Effect.sync(() => !signal.aborted && input.isCurrent());
  const resolve = Effect.gen(function* () {
    // `isCurrent` compares generations: a plugin that starts late is missing from this config.
    yield* input.session.initialConfig;
    if (!(yield* current) || !(yield* belongsToProject) || !(yield* current)) return null;
    yield* holdLiveDetail;
    const known = io.ownerChanges(target).pipe(
      Stream.filter((state) => read(state).decision !== "wait"),
      Stream.runHead,
    );
    while (true) {
      const loaded = yield* known;
      // Membership is read again: the owner may have moved while its detail loaded.
      if (
        Option.isNone(loaded) ||
        read(loaded.value).decision === "refuse" ||
        !(yield* current) ||
        !(yield* belongsToProject) ||
        !(yield* current)
      )
        return null;
      // Missed updates may have started to arrive during that read; then wait for them too.
      const { request, decision } = read(io.owner(target));
      if (decision !== "wait") return decision === "show" ? request : null;
    }
  });
  return Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const request = yield* resolve.pipe(Effect.timeout(io.limit));
        if (request === null || !(yield* current)) return null;
        return yield* Effect.promise(() =>
          input.reveal(request, () => read(io.owner(target), true).decision !== "refuse"),
        );
      }),
    ),
    { signal },
  );
}

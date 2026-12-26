import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  RuntimeRequestId,
  ThreadId,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PluginPageProps, WorkspaceActionResult } from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import * as Schema from "effect/Schema";

import {
  focusRuntimeRequest,
  pageRequestDestination,
  revealProjectRuntimeRequest,
  type RuntimeRequestFocusController,
  type RuntimeRequestSession,
} from "./workspaceRuntimeRequests";

const isThreadId = Schema.is(ThreadId);
const isRequestId = Schema.is(RuntimeRequestId);

type OpenRuntimeRequest = NonNullable<PluginPageProps["actions"]>["openRuntimeRequest"];

/** The owning thread's route, opened from the page location that made the request. */
export interface PageThreadRoute {
  readonly reveal: () => void | Promise<void>;
  /** The page location that made the request is still the current one. */
  readonly atOrigin: () => boolean;
  /** The current location is the exact entry this request pushed. */
  readonly isCurrent: () => boolean;
  /** Returns from that entry to the page. */
  readonly back: () => void;
}

export interface PluginPageActionHost {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** The page's own thread scope, which must also belong to the project. */
  readonly sourceThreadId?: ThreadId;
  /** The page's project when `projectId` is another one it may open requests from. */
  readonly sourceProjectId?: ProjectId;
  /** The request opens over the page, so a later choice there can still replace it. */
  readonly keepsPage?: true;
  readonly entry: Pick<RegisteredPluginPage, "pluginId" | "releaseId">;
  readonly generation: string;
  readonly view: Window;
  /** The request lookup in flight from this page; a newer one replaces it. */
  readonly navigation: () => { current: AbortController | null };
  /**
   * Focus outlives the page: opening a request by route unmounts it. Starts the focus phase for
   * this page and ends the one it replaces.
   */
  readonly startFocus: () => { readonly signal: AbortSignal; readonly finish: () => void };
  /** Project, connection, release generation and page registration are unchanged. */
  readonly hostIsCurrent: () => boolean;
  readonly canRead: () => boolean;
  /** The page is still mounted at the location that made the request. */
  readonly pageIsCurrent: () => boolean;
  readonly readSession: () => RuntimeRequestSession | null;
  readonly threadRoute: (target: ScopedThreadRef) => PageThreadRoute;
  readonly popout: (target: ScopedThreadRef) => Window | undefined;
  readonly revealPopout: (target: ScopedThreadRef) => void;
  /** Uncovers the owner's conversation before its route opens. */
  readonly prepareThread: (target: ScopedThreadRef) => void;
  readonly focus: RuntimeRequestFocusController;
  /** The user is typing on the page, which stays mounted under the request. */
  readonly isTyping?: () => boolean;
  readonly reportUnavailable: () => void;
  readonly loadRequest?: typeof revealProjectRuntimeRequest;
}

/**
 * Opens a pending request from a project page in its owning thread. The page never answers it:
 * T3 keeps the only response controls.
 */
export function createPageRequestAction(host: PluginPageActionHost): OpenRuntimeRequest {
  const { environmentId, projectId } = host;
  const loadRequest = host.loadRequest ?? revealProjectRuntimeRequest;
  return async (owner): Promise<WorkspaceActionResult> => {
    if (
      owner?.environmentId !== environmentId ||
      (owner.projectId !== undefined && owner.projectId !== projectId)
    )
      return { status: "refused", reason: "scope-mismatch" };
    const { threadId, requestId } = owner;
    if (!isThreadId(threadId) || !isRequestId(requestId))
      return { status: "refused", reason: "unavailable" };
    if (!host.canRead()) return { status: "refused", reason: "permission-denied" };
    const session = host.readSession();
    if (!session || !host.pageIsCurrent() || !host.hostIsCurrent())
      return { status: "refused", reason: "inactive" };

    const navigation = host.navigation();
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    const target = scopeThreadRef(environmentId, threadId);
    // Recorded before the lookup: the user may go elsewhere while the owner loads.
    const route = host.threadRoute(target);
    const isCurrent = () =>
      host.hostIsCurrent() && host.canRead() && host.readSession() === session;
    const exit = await loadRequest({
      projectId,
      target,
      requestId,
      entry: host.entry,
      ...(host.sourceThreadId && { sourceThreadId: host.sourceThreadId }),
      ...(host.sourceProjectId && { sourceProjectId: host.sourceProjectId }),
      session,
      generation: host.generation,
      signal: controller.signal,
      isCurrent: () =>
        !controller.signal.aborted && host.pageIsCurrent() && route.atOrigin() && isCurrent(),
      reveal: (request, stillPending) => {
        const popout = host.popout(target);
        // Only route navigation unmounts the page. A pop-out still belongs to its live opener.
        if (!popout && !host.keepsPage && navigation.current === controller)
          navigation.current = null;
        const destination = pageRequestDestination({ popout, view: host.view });
        const focus = host.startFocus();
        return focusRuntimeRequest({
          target,
          request,
          destination,
          focus: host.focus,
          isTyping: popout ? undefined : host.isTyping,
          signal: AbortSignal.any([controller.signal, focus.signal]),
          isCurrent,
          open: () => {
            if (popout) host.revealPopout(target);
            else {
              host.prepareThread(target);
              return route.reveal();
            }
          },
          isAvailable: () =>
            stillPending() &&
            (popout
              ? host.pageIsCurrent() && host.popout(target) === popout
              : (host.pageIsCurrent() && route.atOrigin()) || route.isCurrent()),
          // Only undo what this request did; a later choice by the user stays.
          onUnavailable: () => {
            if (popout) {
              if (host.pageIsCurrent() && host.popout(target) === popout) host.reportUnavailable();
            } else if (route.isCurrent()) {
              route.back();
              host.reportUnavailable();
            }
          },
        }).finally(focus.finish);
      },
    });
    if (navigation.current === controller) navigation.current = null;
    if (exit._tag === "Success" && exit.value) return exit.value;
    if (controller.signal.aborted || !host.pageIsCurrent() || !route.atOrigin())
      return { status: "refused", reason: "inactive" };
    if (!host.canRead()) return { status: "refused", reason: "permission-denied" };
    if (!isCurrent()) return { status: "refused", reason: "inactive" };
    return { status: "refused", reason: "unavailable" };
  };
}

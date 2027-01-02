import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PluginPageProps, PluginPageScope } from "@t3tools/plugin-api/ui";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { getUiComposition } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { watchTyping } from "~/lib/editableFocus";
import { randomUUID } from "~/lib/utils";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "~/rightPanelLayout";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import {
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentScope,
  usePreparedConnection,
} from "~/state/session";
import { revealThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { toastManager } from "../ui/toast";
import {
  createPageRequestAction,
  type PageThreadRoute,
  type PluginPageActionHost,
} from "./pluginPageActions";
import { loadRequestThread, type PluginRequestView } from "./PluginRequestDialog";
import { isRegistered, type RegisteredSurface } from "./registration";
import type { AdmitProject, ProjectAdmission } from "./useProjectNavigation";
import { createRuntimeRequestFocusPort, requestDialogFocusPort } from "./workspaceFocusPort";
import {
  readRuntimeRequestSession,
  workspaceRuntimeRequestGeneration,
} from "./workspaceRuntimeRequests";
import { createWorkspaceSourceAction, openSourceAcrossProjects } from "./workspaceSource";
import { captureSourceOrigin, supersedePendingSource } from "./WorkspaceSourceDialog";

declare module "@tanstack/react-router" {
  interface HistoryState {
    workspaceActivation?: string;
  }
}

const isEnvironmentId = Schema.is(EnvironmentId);
const isProjectId = Schema.is(ProjectId);
const isThreadId = Schema.is(ThreadId);
const focusPort = createRuntimeRequestFocusPort();
const inactive = { status: "refused", reason: "inactive" } as const;

// Opening a request by route unmounts the page, so its focus phase is kept per page outside it.
const pageFocus = new Map<string, AbortController>();
function startPageFocus(key: string) {
  pageFocus.get(key)?.abort();
  const controller = new AbortController();
  pageFocus.set(key, controller);
  const finish = () => {
    if (pageFocus.get(key) === controller) pageFocus.delete(key);
  };
  controller.signal.addEventListener("abort", finish, { once: true });
  return { signal: controller.signal, finish };
}

/** A surface the user stays on, such as a screen's live view, which opens other threads over itself. */
export interface RequestOverlay {
  readonly window: Window;
  /** The chat beside or under the surface, which answers its own thread's requests. */
  readonly chat: {
    readonly threadRef: ScopedThreadRef;
    readonly projectId: ProjectId;
    readonly uncover: () => void;
  } | null;
}

/**
 * Project page actions for a page whose release has a current server feature in the page's
 * environment. Sources open over the page, so closing one returns to the page's own selection.
 */
export function usePluginPageRequestActions(
  page: RegisteredSurface | undefined,
  scope: PluginPageScope,
  /** Where the page is. Empty for an overlay, which no route moves. */
  href: string,
  /** A retained page outlives its project, but its actions and open source must not. */
  visit: object,
  admitProject: AdmitProject,
  overlay?: RequestOverlay,
): {
  readonly actions: PluginPageProps["actions"];
  /** Another project's request, shown over the page. */
  readonly request: PluginRequestView | null;
} {
  const gt = useGT();
  const router = useRouter();
  const view = overlay?.window ?? window;
  const environmentId = isEnvironmentId(scope.environmentId) ? scope.environmentId : null;
  const projectId = isProjectId(scope.projectId) ? scope.projectId : null;
  const sourceThreadId = scope.threadId;
  const environment = page && projectId ? environmentId : null;
  const connection = Option.getOrNull(usePreparedConnection(environment));
  const canRead = useEnvironmentScope(environment, AuthOrchestrationReadScope);
  const generation = useAtomValue(serverEnvironment.configValueAtom(environment), (config) =>
    page && environment
      ? workspaceRuntimeRequestGeneration(config, { environmentId: environment }, page)
      : null,
  );
  const [request, setRequest] = useState<PluginRequestView | null>(null);
  const shownRequest = useRef<PluginRequestView | null>(null);
  const showRequest = (next: PluginRequestView | null) => {
    shownRequest.current = next;
    setRequest(next);
  };
  const navigation = useRef<AbortController | null>(null);
  const mounted = useRef<{ instanceId: number; href: string; visit: object } | null>(null);
  const instanceId = page?.instanceId;
  const isPageMounted = useStableCallback(
    (instanceId: number, href: string, visit: object) =>
      mounted.current?.instanceId === instanceId &&
      mounted.current.href === href &&
      mounted.current.visit === visit &&
      (overlay !== undefined || router.latestLocation.href === href),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fences in-flight request lookups when the page, its location or its host binding changes
  useLayoutEffect(() => {
    if (instanceId === undefined || !connection || !generation || !canRead) return;
    mounted.current = { instanceId, href, visit };
    return () => {
      mounted.current = null;
      navigation.current?.abort();
      shownRequest.current?.close();
    };
  }, [instanceId, href, visit, connection, generation, canRead]);

  if (
    !page ||
    !environmentId ||
    !projectId ||
    !connection ||
    !generation ||
    !canRead ||
    (sourceThreadId !== undefined && !isThreadId(sourceThreadId))
  )
    return { actions: undefined, request: null };

  const hostIsCurrent = () => {
    const project = readProject(scopeProjectRef(environmentId, projectId));
    return (
      project !== null &&
      project.archivedAt == null &&
      readPreparedConnection(environmentId) === connection &&
      readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
      isRegistered(getUiComposition(), page) &&
      workspaceRuntimeRequestGeneration(
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
        { environmentId },
        page,
      ) === generation
    );
  };
  const pageIsCurrent = () => isPageMounted(page.instanceId, href, visit);
  const threadRoute = (target: ScopedThreadRef): PageThreadRoute => {
    const origin = router.history.location;
    const activation = randomUUID();
    const route = {
      to: "/$environmentId/$threadId" as const,
      params: buildThreadRouteParams(target),
      state: { workspaceActivation: activation },
    };
    const destination = router.buildLocation(route).href;
    return {
      reveal: () => router.navigate(route),
      atOrigin: () => router.history.location === origin,
      isCurrent: () => {
        const location = router.history.location;
        return (
          location.href === destination &&
          location.state.__TSR_index === origin.state.__TSR_index + 1 &&
          location.state.workspaceActivation === activation
        );
      },
      back: () => router.history.back(),
    };
  };
  const reportUnavailable = () => toastManager.add({ type: "error", title: gt`Unavailable` });
  const requestHost: PluginPageActionHost = {
    environmentId,
    projectId,
    ...(sourceThreadId !== undefined && { sourceThreadId }),
    entry: page,
    generation,
    view,
    navigation: () => {
      supersedePendingSource(view);
      return navigation;
    },
    startFocus: () =>
      startPageFocus(JSON.stringify([page.instanceId, environmentId, projectId, sourceThreadId])),
    hostIsCurrent,
    canRead: () => readEnvironmentScope(environmentId, AuthOrchestrationReadScope),
    pageIsCurrent,
    readSession: () => readRuntimeRequestSession(environmentId),
    threadRoute,
    popout: threadPopoutWindow,
    revealPopout: revealThreadPopout,
    prepareThread: (target) => {
      const panels = useRightPanelStore.getState();
      const panel = selectThreadRightPanelState(panels.byThreadKey, target);
      if (!panel.isOpen) return;
      panels.consumeMaximizeRequest(target);
      if (panel.maximized) panels.setMaximized(target, false);
      // A narrow-screen panel is a modal sheet that would trap focus away from the request.
      if (
        rightPanelHostRef(target) === target &&
        window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches
      )
        panels.close(target);
    },
    focus: focusPort,
    reportUnavailable,
  };
  const openOwnRequest = createPageRequestAction(requestHost);
  // The user stays on this page: another project's thread opens over it, not by route.
  const openOtherRequest = (
    project: Extract<ProjectAdmission, { status: "admitted" }>,
    isTyping: () => boolean,
  ) => {
    const { invoker } = captureSourceOrigin({ view, projectId, panel: null });
    const admitted = () => hostIsCurrent() && project.isCurrent();
    let opened: PluginRequestView | undefined;
    const open = createPageRequestAction({
      ...requestHost,
      keepsPage: true,
      isTyping,
      projectId: project.projectId,
      sourceProjectId: projectId,
      hostIsCurrent: admitted,
      focus: requestDialogFocusPort,
      prepareThread: () => undefined,
      threadRoute: (target) => {
        const shown = Promise.withResolvers<void>();
        const view: PluginRequestView = {
          target,
          projectId: project.projectId,
          pageProjectId: projectId,
          invoker,
          isCurrent: () => pageIsCurrent() && admitted(),
          onShown: shown.resolve,
          close: () => {
            if (shownRequest.current === view) showRequest(null);
          },
        };
        return {
          reveal: () => {
            opened = view;
            if (!view.isCurrent()) return;
            showRequest(view);
            // As with a route, the time allowed for focus starts once the thread is on screen.
            return shown.promise;
          },
          atOrigin: () => opened === undefined,
          isCurrent: () => shownRequest.current === view && view.isCurrent(),
          back: view.close,
        };
      },
    });
    return async (request: Parameters<typeof open>[0]) => {
      const result = await open(request);
      // A later choice ends this one without returning to it.
      if (result.status !== "completed") opened?.close();
      return result;
    };
  };
  const openInChat = (chat: NonNullable<RequestOverlay["chat"]>) =>
    createPageRequestAction({
      ...requestHost,
      keepsPage: true,
      projectId: chat.projectId,
      sourceProjectId: projectId,
      prepareThread: () => undefined,
      // The chat is already in this window, so it never has to be found in another one.
      popout: (target) => {
        const popout = threadPopoutWindow(target);
        return popout === view ? undefined : popout;
      },
      threadRoute: () => ({
        reveal: chat.uncover,
        atOrigin: pageIsCurrent,
        isCurrent: pageIsCurrent,
        back: () => undefined,
      }),
    });
  const openRuntimeRequest: typeof openOwnRequest = async (resource) => {
    const request = { ...resource };
    if (request.environmentId !== environmentId) return openOwnRequest(request);
    const chat = overlay?.chat;
    if (chat && chat.threadRef.threadId === request.threadId) return openInChat(chat)(request);
    const other = request.projectId === projectId ? undefined : request.projectId;
    if (other === undefined && !overlay) return openOwnRequest(request);
    const project =
      other === undefined
        ? ({ status: "admitted", projectId, isCurrent: hostIsCurrent } as const)
        : admitProject(other);
    if (project.status === "refused") return project;
    const typing = watchTyping(view.document);
    const open = openOtherRequest(project, typing.isTyping);
    // Claimed before the viewer loads, so a later choice on this page replaces this one.
    const claimed = requestHost.navigation();
    claimed.current?.abort();
    const loading = new AbortController();
    claimed.current = loading;
    const openLoaded = async (): ReturnType<typeof open> => {
      try {
        await loadRequestThread();
      } catch {
        if (claimed.current === loading) claimed.current = null;
        return loading.signal.aborted ? inactive : { status: "failed" };
      }
      return loading.signal.aborted ? inactive : open(request);
    };
    return openLoaded().finally(typing.stop);
  };
  const sourceHost = {
    environmentId,
    projectId,
    entry: page,
    hostIsCurrent,
    originIsCurrent: pageIsCurrent,
    allowed: hostIsCurrent,
    navigation: () => navigation,
    surface: visit,
    view,
    destination: () => ({
      reveal: () => undefined,
      isCurrent: pageIsCurrent,
      onUnavailable: reportUnavailable,
    }),
  };
  const openSource = openSourceAcrossProjects(createWorkspaceSourceAction(sourceHost).openSource, {
    ...sourceHost,
    admitProject,
  });
  return { actions: { openRuntimeRequest, openSource }, request };
}

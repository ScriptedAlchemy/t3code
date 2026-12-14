import { useNavigate, useRouter } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveWorkspaceRuntimeRequest } from "@t3tools/client-runtime/state/plugin-activity";
import {
  AuthOrchestrationReadScope,
  RuntimeRequestId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type {
  PluginPageProps,
  PluginPageScope,
  WorkspaceActionResult,
} from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { getUiComposition, readProjectWorkerExecutionEvidence } from "~/federation/uiComposition";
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
  environmentSession,
  readEnvironmentScope,
  readPreparedConnection,
  usePreparedConnection,
} from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { revealThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { createWorkspaceSourceAction } from "./workspaceSource";
import { toastManager } from "../ui/toast";
import {
  focusRuntimeRequest,
  revealProjectRuntimeRequest,
  workspaceRuntimeRequestGeneration,
  type RuntimeRequestResource,
} from "./workspaceRuntimeRequests";

declare module "@tanstack/react-router" {
  interface HistoryState {
    workspaceActivation?: string;
  }
}

const isThreadId = Schema.is(ThreadId);
const isRuntimeRequestId = Schema.is(RuntimeRequestId);

export function usePluginPageRequestActions(
  page: RegisteredPluginPage,
  scope: PluginPageScope,
  pageIsCurrent: () => boolean,
): PluginPageProps["actions"] {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const registry = getUiComposition();
  const connection = Option.getOrNull(usePreparedConnection(scope.environmentId ?? null));
  const [lease] = useState(() => {
    let active = false;
    return {
      isActive: () => active,
      setActive: (next: boolean) => {
        active = next;
      },
    };
  });
  const navigation = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the external canonical request read when its page or connection leaves
  useLayoutEffect(() => {
    lease.setActive(connection !== null);
    return () => {
      lease.setActive(false);
      navigation.current?.abort();
    };
  }, [lease, connection, navigation]);
  const evidence = readProjectWorkerExecutionEvidence(page.instanceId);
  const { environmentId, projectId } = scope;
  if (page.kind !== "navigation.page" || !environmentId || !projectId || evidence === undefined)
    return undefined;

  const hostIsCurrent = () =>
    connection !== null &&
    readPreparedConnection(environmentId) === connection &&
    getUiComposition() === registry &&
    registry
      .getSnapshot()
      .pages.some((entry) => entry.id === page.id && entry.instanceId === page.instanceId);
  const projectIsAvailable = () => {
    const project = readProject(scopeProjectRef(environmentId, projectId));
    return project !== null && (project.archivedAt == null || evidence.includeArchived);
  };
  const readSession = () =>
    Option.getOrNull(
      AsyncResult.getOrElse(
        appAtomRegistry.get(environmentSession.transportSessionAtom(environmentId)),
        () => Option.none(),
      ),
    );
  const threadDestination = (target: ScopedThreadRef) => {
    const origin = router.latestLocation;
    const activation = randomUUID();
    const route = {
      to: "/$environmentId/$threadId" as const,
      params: buildThreadRouteParams(target),
      state: { workspaceActivation: activation },
    };
    const href = router.buildLocation(route).href;
    return {
      reveal: () => navigate(route),
      atOrigin: () => router.latestLocation === origin,
      isCurrent: () =>
        router.latestLocation.href === href &&
        router.latestLocation.state.__TSR_index === origin.state.__TSR_index + 1 &&
        router.latestLocation.state.workspaceActivation === activation,
      onUnavailable: () => {
        router.history.back();
        toastManager.add({ type: "error", title: gt`Unavailable` });
      },
    };
  };
  const openRuntimeRequest = async (
    input: RuntimeRequestResource,
  ): Promise<WorkspaceActionResult> => {
    const resource: RuntimeRequestResource = {
      kind: "runtime-request",
      environmentId: input.environmentId,
      threadId: input.threadId,
      requestId: input.requestId,
    };
    navigation.current?.abort();
    if (!lease.isActive() || !pageIsCurrent() || !hostIsCurrent())
      return { status: "refused", reason: "inactive" };
    if (resource.environmentId !== environmentId)
      return { status: "refused", reason: "scope-mismatch" };
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return { status: "refused", reason: "permission-denied" };
    if (!isThreadId(resource.threadId) || !isRuntimeRequestId(resource.requestId))
      return { status: "refused", reason: "unavailable" };
    const target = scopeThreadRef(environmentId, resource.threadId);
    const requestScope = { environmentId, projectId, threadId: target.threadId };
    const readGeneration = () =>
      workspaceRuntimeRequestGeneration(
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
        requestScope,
        page,
      );
    const generation = readGeneration();
    const session = readSession();
    if (generation === null || session === null || !projectIsAvailable())
      return { status: "refused", reason: "unavailable" };
    const controller = new AbortController();
    navigation.current = controller;
    const hostScopeIsCurrent = () =>
      hostIsCurrent() &&
      projectIsAvailable() &&
      readSession() === session &&
      readGeneration() === generation &&
      readEnvironmentScope(environmentId, AuthOrchestrationReadScope);
    const resolveRequest = () => {
      const state = appAtomRegistry.get(environmentThreadDetails.stateAtom(target));
      const owner = Option.getOrNull(state.data);
      if (Option.isSome(state.error)) return null;
      return resolveWorkspaceRuntimeRequest({
        scope: requestScope,
        resource,
        sourceThreadIds: [target.threadId],
        root: owner,
        rootStatus: state.status,
        owner,
        ownerStatus: state.status,
      });
    };
    const exit = await revealProjectRuntimeRequest({
      scope: requestScope,
      resource,
      root: target,
      target,
      panel: page,
      session,
      generation,
      isCurrent: () =>
        !controller.signal.aborted && lease.isActive() && pageIsCurrent() && hostScopeIsCurrent(),
      signal: controller.signal,
      reveal: (request) => {
        // Validation has finished; leaving this page now must not cancel the destination focus.
        navigation.current = null;
        const popout = threadPopoutWindow(target);
        const destination = popout
          ? {
              reveal: () => revealThreadPopout(target),
              atOrigin: () => false,
              isCurrent: () => threadPopoutWindow(target) === popout,
              onUnavailable: () => toastManager.add({ type: "error", title: gt`Unavailable` }),
            }
          : threadDestination(target);
        focusRuntimeRequest({
          target,
          request,
          area: request.kind === "user_input" ? "composer" : "conversation",
          document: (popout ?? window).document,
          reveal: () => {
            if (popout) {
              destination.reveal();
              return;
            }
            const panels = useRightPanelStore.getState();
            const panel = selectThreadRightPanelState(panels.byThreadKey, target);
            if (panel.isOpen) {
              panels.consumeMaximizeRequest(target);
              if (panel.maximized) panels.setMaximized(target, false);
              // On narrow screens a restored panel is a modal sheet that still traps focus.
              if (
                rightPanelHostRef(target) === target &&
                window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches
              ) {
                panels.close(target);
              }
            }
            void destination.reveal();
          },
          isAvailable: () =>
            (destination.isCurrent() || destination.atOrigin()) &&
            hostScopeIsCurrent() &&
            resolveRequest() !== null,
          onUnavailable: () => {
            if (destination.isCurrent()) destination.onUnavailable();
          },
        });
        return popout ? { status: "completed", returnFocus: false } : { status: "completed" };
      },
    });
    if (navigation.current === controller) navigation.current = null;
    if (exit._tag === "Success" && exit.value) return exit.value;
    return {
      status: "refused",
      reason:
        !lease.isActive() || !pageIsCurrent() || !hostIsCurrent()
          ? "inactive"
          : !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
            ? "permission-denied"
            : "unavailable",
    };
  };
  const { openSource } = createWorkspaceSourceAction({
    environmentId,
    projectId,
    entry: page,
    hostIsCurrent,
    originIsCurrent: () => lease.isActive() && pageIsCurrent(),
    allowed: projectIsAvailable,
    navigation: () => navigation,
    view: window,
    destination: threadDestination,
  });
  return { openRuntimeRequest, openSource };
}

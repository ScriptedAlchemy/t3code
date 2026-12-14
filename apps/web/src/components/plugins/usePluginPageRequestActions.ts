import { useNavigate, useRouter } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveWorkspaceRuntimeRequest } from "@t3tools/client-runtime/state/plugin-activity";
import { AuthOrchestrationReadScope, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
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
        const origin = router.latestLocation;
        const destination = {
          to: "/$environmentId/$threadId" as const,
          params: buildThreadRouteParams(target),
        };
        const destinationHref = router.buildLocation(destination).href;
        const popout = threadPopoutWindow(target);
        const atDestination = () =>
          !popout &&
          router.latestLocation.href === destinationHref &&
          router.latestLocation.state.__TSR_index === origin.state.__TSR_index + 1;
        focusRuntimeRequest({
          target,
          request,
          area: request.kind === "user_input" ? "composer" : "conversation",
          document: (popout ?? window).document,
          reveal: () => {
            if (popout) revealThreadPopout(target);
            else void navigate(destination);
          },
          isAvailable: () =>
            hostScopeIsCurrent() &&
            resolveRequest() !== null &&
            (router.latestLocation.href === origin.href || atDestination()),
          onUnavailable: () => {
            if (atDestination()) router.history.back();
            toastManager.add({ type: "error", title: gt`Unavailable` });
          },
        });
      },
    });
    if (navigation.current === controller) navigation.current = null;
    if (exit._tag === "Success" && exit.value) return { status: "completed" };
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
    reveal: (target) =>
      navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target),
      }),
  });
  return { openRuntimeRequest, openSource };
}

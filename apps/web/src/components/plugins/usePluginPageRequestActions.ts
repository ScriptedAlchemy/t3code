import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationReadScope, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type {
  PluginPageProps,
  PluginPageScope,
  WorkspaceActionResult,
} from "@t3tools/plugin-api/ui";
import type { RegisteredPluginPage } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef } from "react";

import { getUiComposition, readProjectWorkerExecutionEvidence } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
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
import { buildThreadRouteParams, isThreadRoutePathname } from "~/threadRoutes";
import { createWorkspaceSourceAction } from "./workspaceSource";
import { toastManager } from "../ui/toast";
import {
  focusRuntimeRequest,
  readRuntimeRequestSession,
  revealProjectRuntimeRequest,
  workspaceRuntimeRequestGeneration,
} from "./workspaceRuntimeRequests";

const isThreadId = Schema.is(ThreadId);
const isRequestId = Schema.is(RuntimeRequestId);

export function usePageActions(
  page: RegisteredPluginPage | undefined,
  { environmentId, projectId, threadId: sourceThreadId }: PluginPageScope,
  href: string,
): PluginPageProps["actions"] {
  const gt = useGT();
  const router = useRouter();
  const evidence =
    page?.kind === "navigation.page"
      ? readProjectWorkerExecutionEvidence(page.instanceId)
      : undefined;
  const environment = evidence && environmentId && projectId ? environmentId : null;
  const connection = Option.getOrNull(usePreparedConnection(environment));
  const canRead = useEnvironmentScope(environment, AuthOrchestrationReadScope);
  const generation = useAtomValue(serverEnvironment.configValueAtom(environment), (config) =>
    page && environmentId
      ? workspaceRuntimeRequestGeneration(config, { environmentId }, page)
      : null,
  );
  const navigation = useRef<AbortController | null>(null);
  const instanceId = page?.instanceId;
  const mounted = useRef<{ instanceId: number; href: string } | null>(null);
  const isPageMounted = useStableCallback(
    (instanceId: number, href: string) =>
      mounted.current?.instanceId === instanceId &&
      mounted.current.href === href &&
      router.latestLocation.href === href,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke in-flight membership reads when the page or its host binding changes
  useLayoutEffect(() => {
    if (instanceId === undefined || !connection || !generation || !canRead) return;
    mounted.current = { instanceId, href };
    return () => {
      mounted.current = null;
      navigation.current?.abort();
    };
  }, [instanceId, href, connection, generation, canRead]);

  if (!page || !environmentId || !projectId || !evidence || !connection || !generation || !canRead)
    return undefined;

  const hostIsCurrent = () => {
    const project = readProject(scopeProjectRef(environmentId, projectId));
    return (
      project !== null &&
      (project.archivedAt == null || evidence.includeArchived) &&
      readPreparedConnection(environmentId) === connection &&
      readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
      getUiComposition()
        .getSnapshot()
        .pages.some((entry) => entry.id === page.id && entry.instanceId === page.instanceId) &&
      workspaceRuntimeRequestGeneration(
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
        { environmentId },
        page,
      ) === generation
    );
  };

  const pageIsCurrent = () => isPageMounted(page.instanceId, href);
  const { openSource } = createWorkspaceSourceAction({
    environmentId,
    projectId,
    entry: page,
    hostIsCurrent,
    originIsCurrent: pageIsCurrent,
    allowed: hostIsCurrent,
    navigation: () => navigation,
    view: window,
    reveal: (target) =>
      router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target),
      }),
  });
  const openRuntimeRequest: NonNullable<PluginPageProps["actions"]>["openRuntimeRequest"] = async (
    owner,
  ) => {
    if (
      owner?.environmentId !== environmentId ||
      (owner.projectId !== undefined && owner.projectId !== projectId)
    )
      return { status: "refused", reason: "scope-mismatch" };
    const { threadId, requestId } = owner;
    if (!isThreadId(threadId) || !isRequestId(requestId))
      return { status: "refused", reason: "unavailable" };
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return { status: "refused", reason: "permission-denied" };
    const session = readRuntimeRequestSession(environmentId);
    if (!session || !pageIsCurrent() || !hostIsCurrent())
      return { status: "refused", reason: "inactive" };

    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    const target = scopeThreadRef(environmentId, threadId);
    const isCurrent = () => hostIsCurrent() && readRuntimeRequestSession(environmentId) === session;
    let focused: Promise<WorkspaceActionResult> | undefined;
    const exit = await revealProjectRuntimeRequest({
      entry: page,
      session,
      generation,
      scope: { ...target, projectId },
      resource: { kind: "runtime-request", ...target, requestId },
      root: target,
      target,
      ...(sourceThreadId && { sourceThreadId }),
      signal: controller.signal,
      isCurrent: () => !controller.signal.aborted && pageIsCurrent() && isCurrent(),
      reveal: (request, stillPending) => {
        navigation.current = null;
        const popout = threadPopoutWindow(target);
        const originIndex = router.history.location.state.__TSR_index;
        const atDestination = () => {
          const location = router.history.location;
          return (
            location.state.__TSR_index === originIndex + 1 &&
            isThreadRoutePathname(location.pathname, target)
          );
        };
        focused = focusRuntimeRequest({
          target,
          request,
          document: (popout ?? window).document,
          open: () => {
            if (popout) revealThreadPopout(target);
            else
              void router.navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(target),
              });
          },
          isAvailable: () =>
            isCurrent() && stillPending() && (pageIsCurrent() || (!popout && atDestination())),
          onUnavailable: () => {
            if (!popout && atDestination()) router.history.back();
            toastManager.add({ type: "error", title: gt`Unavailable` });
          },
        });
      },
    });
    if (navigation.current === controller) navigation.current = null;
    if (exit._tag === "Success" && exit.value && focused) return focused;
    return { status: "refused", reason: "unavailable" };
  };
  return { openRuntimeRequest, openSource };
}

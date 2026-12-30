import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { resolveWorkspaceRuntimeRequest } from "@t3tools/client-runtime/state/plugin-activity";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
} from "@t3tools/contracts/auth";
import {
  RuntimeRequestId,
  ThreadId,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  createActivityController,
  WorkspacePanelSurface,
  useWorkspacePanels,
  type ActivityScope,
  type WorkspaceActionResult,
  type WorkspaceActionButtonProps,
  type WorkspaceObservation,
  type WorkspacePanelProps,
  type WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import type { RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { isWebUrl } from "@t3tools/shared/url";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { HostFeatureClientProvider } from "~/federation/featureClient";
import { getUiComposition, useUiComposition } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { watchTyping } from "~/lib/editableFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { randomUUID } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import { readThreadPreviewState } from "~/previewStateStore";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { deviceEnvironment } from "~/state/device";
import { readProject } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import {
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentScope,
  usePreparedConnection,
} from "~/state/session";
import { workspaceActivityAtom } from "~/state/workspaceActivity";
import { revealThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { whenSideThreadShown } from "../chat/sideThreadShown";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { pluginControls } from "./PluginControls";
import { useOperatorPresenceSnapshot } from "./useOperatorPresence";
import { usePluginPresentation } from "./pluginPresentation";
import { useProjectNavigation } from "./useProjectNavigation";
import { followedFile } from "./useFollowWorkspacePanel";
import { createWorkspaceSourceAction, openSourceAcrossProjects } from "./workspaceSource";
import { supersedePendingSource, WorkspaceSourceDialog } from "./WorkspaceSourceDialog";
import { WorkspaceResourceView } from "./WorkspaceResourceView";
import { WorkspaceHostContext } from "./workspaceHostContext";
import { isThreadConnected } from "./requestDecision";
import { createRuntimeRequestFocusPort } from "./workspaceFocusPort";
import { createWorkspaceObservationOwner } from "./workspaceObservations";
import {
  focusRuntimeRequest,
  readRuntimeRequestSession,
  readThreadRequest,
  requestDestination,
  revealProjectRuntimeRequest,
  workspaceRuntimeRequestGeneration,
  type LiveRuntimeRequest,
  type RuntimeRequestResource,
} from "./workspaceRuntimeRequests";

const isThreadId = Schema.is(ThreadId);
const isRuntimeRequestId = Schema.is(RuntimeRequestId);
const focusPort = createRuntimeRequestFocusPort();
/** Bounds a side chat that never loads. */
const SIDE_THREAD_TIMEOUT_MS = 10_000;

// Runtime request focus outlives the panel that started it: opening the request in the
// panel's own thread closes that panel. One navigation per registration and thread;
// a newer request supersedes it, and host currency checks end it after dispose.
const runtimeRequestNavigations = new Map<string, AbortController>();
function startRuntimeRequestNavigation(key: string) {
  runtimeRequestNavigations.get(key)?.abort();
  const controller = new AbortController();
  runtimeRequestNavigations.set(key, controller);
  const finish = () => {
    if (runtimeRequestNavigations.get(key) === controller) runtimeRequestNavigations.delete(key);
  };
  controller.signal.addEventListener("abort", finish, { once: true });
  return { controller, finish };
}

function WorkspaceActionButton(props: WorkspaceActionButtonProps) {
  return <Button variant="outline" size="sm" {...props} />;
}

function PanelUnavailable() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-5 text-center text-sm text-muted-foreground">
      <T>This workspace panel is unavailable. Enable its plugin to open it again.</T>
    </div>
  );
}

function WorkspacePanelInstance(props: {
  readonly entry: RegisteredWorkspacePanel;
  readonly scope: ActivityScope;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly followSession?: object | undefined;
  readonly connection: object | null;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  // A renderer cannot follow its canvas into another window's document.
  const presentation = usePluginPresentation(
    view === window ? props.entry : undefined,
    props.scope.environmentId,
  );
  const navigate = useNavigate();
  const activityKey = JSON.stringify([
    props.scope,
    {
      agent: gt`Agent`,
      fileChange: gt`File change`,
      fileSearch: gt`File search`,
      webSearch: gt`Web search`,
      command: gt`Command`,
      tool: gt`Tool`,
      checkpoint: gt`Checkpoint`,
    },
  ]);
  const activityState = useAtomValue(workspaceActivityAtom(activityKey));
  const activity = activityState.snapshot;
  const [owner] = useState(() => createActivityController(activity));
  const [captures] = useState(() => createWorkspaceObservationOwner(props.scope));
  const navigation = useRef<AbortController | null>(null);
  const requestLookup = useRef<AbortController | null>(null);
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const canReadFiles = useEnvironmentScope(props.threadRef.environmentId, AuthFilesystemReadScope);
  const canReadScreens = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationReadScope,
  );
  const canControlPreview = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthPreviewOperateScope,
  );
  const connection = props.connection;
  const scope = props.scope;
  const { environmentId } = props.threadRef;
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const featureGeneration = useAtomValue(configAtom, (config) =>
    workspaceRuntimeRequestGeneration(config, scope, props.entry),
  );
  const readFeatureGeneration = () =>
    workspaceRuntimeRequestGeneration(appAtomRegistry.get(configAtom), scope, props.entry);
  const projectEvidence = (config: ServerConfig | null) =>
    config?.featurePlugins?.find((plugin) => plugin.pluginId === props.entry.pluginId)
      ?.projectExecutionEvidence;
  const projectRequestEvidence = useAtomValue(configAtom, projectEvidence);
  const operatorPresence = useOperatorPresenceSnapshot(
    view,
    props.threadRef,
    props.projectId,
    connection !== null && canReadScreens && canOperate && activity.actors.length > 0
      ? featureGeneration
      : null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the external controller and capture owner for this scope, connection generation and plugin registration
  useLayoutEffect(() => {
    owner.resume();
    captures.resume();
    return () => {
      navigation.current?.abort();
      requestLookup.current?.abort();
      captures.dispose();
      owner.dispose();
    };
  }, [owner, captures, navigation, requestLookup]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the canonical atom snapshot to the plugin's external-store subscription
  useLayoutEffect(() => {
    owner.resume();
    owner.publish(activity);
  }, [owner, activity]);
  const resourceAllowed = (resource: WorkspaceResource) => {
    if (resource.environmentId !== scope.environmentId) return false;
    return activityState.sourceThreadIds.includes(resource.threadId);
  };
  const registry = getUiComposition();
  const hostIsCurrent = () =>
    connection !== null &&
    readPreparedConnection(environmentId) === connection &&
    getUiComposition() === registry &&
    registry
      .getSnapshot()
      .workspacePanels.some((panel) => panel.instanceId === props.entry.instanceId);
  const isCurrent = () => captures.isActive() && hostIsCurrent();
  const activitySources = () =>
    appAtomRegistry.get(workspaceActivityAtom(activityKey)).sourceThreadIds;
  const readThread = (ref: ScopedThreadRef) =>
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection ?? null;
  const readThreadStatus = (ref: ScopedThreadRef) =>
    appAtomRegistry.get(environmentThreadDetails.statusAtom(ref));
  const resolveRequest = (resource: RuntimeRequestResource) => {
    const source = scopeThreadRef(environmentId, resource.threadId as ThreadId);
    return resolveWorkspaceRuntimeRequest({
      scope,
      resource,
      sourceThreadIds: activitySources(),
      root: readThread(props.threadRef),
      rootStatus: readThreadStatus(props.threadRef),
      owner: readThread(source),
      ownerStatus: readThreadStatus(source),
    });
  };
  const requestDecision = (
    target: ScopedThreadRef,
    requestId: RuntimeRequestResource["requestId"],
    opened = false,
  ) =>
    readThreadRequest(
      appAtomRegistry.get(environmentThreadDetails.stateAtom(target)),
      target,
      requestId,
      { opened },
    ).decision;
  const projectRootIsCurrent = (includeArchived = false) => {
    const root = readThread(props.threadRef)?.thread;
    const project = readProject(scopeProjectRef(environmentId, props.projectId));
    return (
      project !== null &&
      (project.archivedAt == null || includeArchived) &&
      isThreadConnected(readThreadStatus(props.threadRef)) &&
      root?.id === scope.threadId &&
      root.projectId === scope.projectId &&
      root.deletedAt === null
    );
  };
  const router = useRouter();
  const { projectNavigation, admitProject } = useProjectNavigation({
    entry: props.entry,
    scope,
    originIsCurrent: captures.isActive,
  });
  const navigationKey = `${props.entry.instanceId}:${scopedThreadKey(props.threadRef)}`;
  const claimRequestNavigation = () => {
    navigation.current?.abort();
    supersedePendingSource(view);
    const { controller, finish } = startRuntimeRequestNavigation(navigationKey);
    const typing = watchTyping(view.document);
    return {
      controller,
      isTyping: typing.isTyping,
      finish: () => {
        typing.stop();
        finish();
      },
    };
  };
  const reportUnavailable = () => toastManager.add({ type: "error", title: gt`Unavailable` });
  const sourceHost = {
    environmentId,
    projectId: props.projectId,
    entry: props.entry,
    hostIsCurrent,
    originIsCurrent: captures.isActive,
    // Read when a source claims the panel, which ends a request still being looked up.
    navigation: () => {
      runtimeRequestNavigations.get(navigationKey)?.abort();
      return navigation;
    },
    view,
  };
  const sourceActions = createWorkspaceSourceAction({
    ...sourceHost,
    allowed: (target) => projectRootIsCurrent() && activitySources().includes(target.threadId),
    parent: props.threadRef,
    destination: (target) => {
      if (target.threadId === props.threadRef.threadId) return;
      const panels = useRightPanelStore.getState();
      const origin = selectActiveRightPanelSurface(panels.byThreadKey, props.threadRef);
      const location = router.history.location;
      const revision = panels.getUserActionRevision(props.threadRef) + 1;
      const isCurrent = () => {
        const active = selectActiveRightPanelSurface(
          useRightPanelStore.getState().byThreadKey,
          props.threadRef,
        );
        return (
          router.history.location === location &&
          panels.getUserActionRevision(props.threadRef) === revision &&
          active?.kind === "thread" &&
          active.threadId === target.threadId
        );
      };
      return {
        reveal: () => panels.openThread(props.threadRef, target.threadId, origin?.id),
        isCurrent,
        // Report the failure even after the dialog returned to the origin, but only move
        // the panel back while it still shows the side chat this request opened.
        onUnavailable: () => {
          if (origin && isCurrent()) panels.activateSurface(props.threadRef, origin.id);
          reportUnavailable();
        },
      };
    },
  });
  // Another project's file opens over the panel, so its thread never joins this one's tabs.
  const openSource = openSourceAcrossProjects(sourceActions.openSource, {
    ...sourceHost,
    allowed: () => projectRootIsCurrent(),
    surface: captures,
    admitProject,
    destination: () => ({
      reveal: () => undefined,
      isCurrent: captures.isActive,
      onUnavailable: reportUnavailable,
    }),
  });
  const revealRequest = (
    target: ScopedThreadRef,
    request: LiveRuntimeRequest,
    signal: AbortSignal,
    isTyping: () => boolean,
    stillPending: () => boolean,
  ): Promise<WorkspaceActionResult> => {
    const panels = useRightPanelStore.getState();
    const origin = selectActiveRightPanelSurface(panels.byThreadKey, props.threadRef);
    const ownThread = target.threadId === props.threadRef.threadId;
    const popout = threadPopoutWindow(target);
    const destination = requestDestination({ ownThread, popout, view, mainWindow: window });
    const generation = readFeatureGeneration();
    const session = readRuntimeRequestSession(environmentId);
    if (session === null) return Promise.resolve({ status: "refused", reason: "inactive" });
    const location = router.history.location;
    let panelRevision = panels.getUserActionRevision(props.threadRef);
    const usesPanel = ownThread || destination.inPanel;
    const ownsPanel = () =>
      router.history.location === location &&
      panels.getUserActionRevision(props.threadRef) === panelRevision;
    return focusRuntimeRequest({
      target,
      request,
      destination,
      focus: focusPort,
      signal,
      // The panel may unmount on purpose (its own thread closes it), so currency follows
      // the host registration and connection, not this component. Another tab chosen since
      // then replaces the request.
      isCurrent: () =>
        hostIsCurrent() &&
        readRuntimeRequestSession(environmentId) === session &&
        (!usesPanel || ownsPanel()),
      isTyping: destination.window === view ? isTyping : undefined,
      open: () => {
        if (ownThread) panels.close(props.threadRef);
        else if (popout) revealThreadPopout(target);
        else if (!destination.inPanel)
          return navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(target),
          });
        else panels.openThread(props.threadRef, target.threadId, origin?.id, isTyping());
        panelRevision = panels.getUserActionRevision(props.threadRef);
        if (!destination.inPanel) return;
        // The time allowed for focus starts once the side chat is on screen.
        const left = new AbortController();
        const stops = [useRightPanelStore.subscribe, router.history.subscribe].map((subscribe) =>
          subscribe(() => {
            if (!ownsPanel()) left.abort();
          }),
        );
        return whenSideThreadShown(
          target,
          AbortSignal.any([signal, left.signal, AbortSignal.timeout(SIDE_THREAD_TIMEOUT_MS)]),
        ).finally(() => {
          for (const stop of stops) stop();
        });
      },
      isAvailable: () =>
        readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
        readFeatureGeneration() === generation &&
        stillPending(),
      onUnavailable: () => {
        if (origin && usesPanel) panels.activateSurface(props.threadRef, origin.id);
        toastManager.add({ type: "error", title: gt`Unavailable` });
      },
    });
  };
  /** Admission of the project a request names when that is not the panel's own. */
  const otherProject = ({ projectId }: RuntimeRequestResource) =>
    projectId === undefined || projectId === props.projectId ? undefined : admitProject(projectId);
  const openRuntimeRequest = (
    resource: RuntimeRequestResource,
  ): ReturnType<WorkspacePanelProps["actions"]["openResource"]> => {
    const { environmentId: requestedEnvironmentId, threadId, requestId } = resource;
    if (requestedEnvironmentId !== environmentId)
      return { status: "refused", reason: "scope-mismatch" };
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return { status: "refused", reason: "permission-denied" };
    if (!isThreadId(threadId) || !isRuntimeRequestId(requestId))
      return { status: "refused", reason: "unavailable" };
    const other = otherProject(resource);
    if (other?.status === "refused") return other;
    const target = scopeThreadRef(environmentId, threadId);
    const inActivity = !other && activitySources().includes(threadId);
    const resolveActivityRequest = () =>
      resolveRequest({ kind: "runtime-request", ...target, requestId });
    const request = inActivity ? resolveActivityRequest() : null;
    if (request !== null) {
      const { controller, isTyping, finish } = claimRequestNavigation();
      return {
        status: "pending",
        result: revealRequest(
          target,
          request,
          controller.signal,
          isTyping,
          () => projectRootIsCurrent(true) && requestDecision(target, requestId, true) !== "refuse",
        ).finally(finish),
      };
    }
    const evidence = projectEvidence(appAtomRegistry.get(configAtom));
    if (!evidence)
      return { status: "refused", reason: inActivity ? "unavailable" : "scope-mismatch" };
    if (requestDecision(target, requestId) === "refuse")
      return { status: "refused", reason: "unavailable" };
    const generation = readFeatureGeneration();
    const session = readRuntimeRequestSession(environmentId);
    if (generation === null || session === null || !projectRootIsCurrent(evidence.includeArchived))
      return { status: "refused", reason: "unavailable" };

    const panels = useRightPanelStore.getState();
    const location = router.history.location;
    const revision = panels.getUserActionRevision(props.threadRef);
    const { controller, isTyping, finish } = claimRequestNavigation();
    requestLookup.current = controller;
    const projectIsCurrent = () =>
      readRuntimeRequestSession(environmentId) === session &&
      readFeatureGeneration() === generation &&
      projectEvidence(appAtomRegistry.get(configAtom))?.includeArchived ===
        evidence.includeArchived &&
      projectRootIsCurrent(evidence.includeArchived) &&
      (other?.isCurrent() ?? true);
    const lookupIsCurrent = () =>
      isCurrent() &&
      readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
      projectIsCurrent() &&
      router.history.location === location &&
      panels.getUserActionRevision(props.threadRef) === revision;
    const clearLookup = () => {
      if (requestLookup.current === controller) requestLookup.current = null;
    };
    const result = revealProjectRuntimeRequest({
      projectId: other?.projectId ?? props.projectId,
      sourceProjectId: props.projectId,
      target,
      requestId,
      entry: props.entry,
      sourceThreadId: props.threadRef.threadId,
      session,
      generation,
      isCurrent: lookupIsCurrent,
      signal: controller.signal,
      reveal: (request, ownerStillPending) => {
        clearLookup();
        return revealRequest(
          target,
          request,
          controller.signal,
          isTyping,
          () => projectIsCurrent() && ownerStillPending(),
        );
      },
    })
      .then((exit): WorkspaceActionResult => {
        if (exit._tag === "Success" && exit.value !== null) return exit.value;
        if (controller.signal.aborted || !lookupIsCurrent())
          return { status: "refused", reason: "inactive" };
        toastManager.add({ type: "error", title: gt`Unavailable` });
        return { status: "refused", reason: "unavailable" };
      })
      .finally(() => {
        clearLookup();
        finish();
      });
    return { status: "pending", result };
  };
  const attachObservation = useStableCallback(
    (observation: WorkspaceObservation): WorkspaceActionResult => {
      if (!isCurrent()) return { status: "refused", reason: "inactive" };
      const sources = activitySources();
      const canAttachResource = (resource: WorkspaceResource) =>
        resource.environmentId === environmentId && sources.includes(resource.threadId);
      if (!canAttachResource(observation.resource))
        return { status: "refused", reason: "scope-mismatch" };
      const sourceRef = scopeThreadRef(
        observation.resource.environmentId as EnvironmentId,
        observation.resource.threadId as ThreadId,
      );
      if (
        appAtomRegistry.get(environmentThreadDetails.statusAtom(sourceRef)) === "deleted" ||
        appAtomRegistry.get(environmentThreadDetails.statusAtom(props.threadRef)) === "deleted"
      ) {
        return { status: "refused", reason: "unavailable" };
      }
      const currentConnection = readPreparedConnection(props.threadRef.environmentId);
      const capture = captures.resolve(observation, {
        scope,
        connection: currentConnection,
        canAttach:
          readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
          readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
          (observation.resource.kind !== "file" ||
            readEnvironmentScope(environmentId, AuthFilesystemReadScope)),
        resourceAllowed: canAttachResource,
      });
      if ("status" in capture) return capture;
      if (capture.image) {
        const id = ChatAttachmentId.make(randomUUID());
        const name = `${observation.resource.kind}-${id}.png`;
        const file = new File([capture.image.blob], name, { type: capture.image.blob.type });
        const previewUrl = URL.createObjectURL(file);
        const added = useComposerDraftStore.getState().addImages(props.composerDraftTarget, [
          {
            type: "image",
            id,
            name,
            mimeType: file.type,
            sizeBytes: file.size,
            file,
            previewUrl,
            source: {
              kind: "snap-shot",
              capturedAt: capture.image.capturedAt,
              appName: gt`Follow`,
              windowTitle: capture.observation.label,
              accessibleText: `${capture.observation.label}\n${observation.resource.environmentId} / ${observation.resource.threadId}`,
            },
          },
        ]);
        if (!added.includes(id)) {
          URL.revokeObjectURL(previewUrl);
          return { status: "failed" };
        }
        return { status: "completed" };
      }
      const suffix = capture.truncated ? gt`Excerpt` : gt`Context`;
      const name = `${observation.resource.kind}-${suffix}-${capture.observation.id}.txt`;
      const body = `${capture.observation.label}\n${capture.observation.resource.environmentId} / ${capture.observation.resource.threadId}\n\n${capture.text}`;
      const file = new File([body], name, { type: "text/plain" });
      const id = ChatAttachmentId.make(randomUUID());
      const added = useComposerDraftStore.getState().addFiles(
        props.composerDraftTarget,
        [
          {
            type: "file",
            id,
            name,
            mimeType: file.type,
            sizeBytes: file.size,
            file,
            source: { _tag: "pasted-text" },
          },
        ],
        { appendReference: true },
      );
      return added.committedIds.includes(id) ? { status: "completed" } : { status: "failed" };
    },
  );
  const canOpenResource = (resource: WorkspaceResource) => {
    if (resource.kind === "runtime-request") {
      const { environmentId: requestedEnvironmentId, threadId, requestId } = resource;
      if (
        requestedEnvironmentId !== environmentId ||
        !canReadScreens ||
        !isCurrent() ||
        !isThreadId(threadId) ||
        !isRuntimeRequestId(requestId)
      )
        return false;
      const other = otherProject(resource);
      if (other?.status === "refused") return false;
      const inActivity = !other && activitySources().includes(threadId);
      if (inActivity && resolveRequest(resource) !== null) return true;
      if (
        featureGeneration === null ||
        !projectRequestEvidence ||
        !projectRootIsCurrent(projectRequestEvidence.includeArchived)
      )
        return false;
      return requestDecision(scopeThreadRef(environmentId, threadId), requestId) !== "refuse";
    }
    if (!connection || !resourceAllowed(resource)) return false;
    switch (resource.kind) {
      case "file":
        return (
          canReadFiles &&
          canReadScreens &&
          isCurrent() &&
          activitySources().includes(resource.threadId)
        );
      case "preview":
        return (
          canControlPreview &&
          Boolean(
            readThreadPreviewState(
              scopeThreadRef(
                resource.environmentId as EnvironmentId,
                resource.threadId as ThreadId,
              ),
            ).sessions[resource.tabId],
          )
        );
      case "device":
        return (
          canOperate &&
          AsyncResult.getOrElse(
            appAtomRegistry.get(
              deviceEnvironment.state({ environmentId: props.threadRef.environmentId, input: {} }),
            ),
            () => null,
          )?.sessions.some(
            (session) =>
              session.threadId === resource.threadId &&
              session.hostId === resource.hostId &&
              session.deviceId === resource.deviceId &&
              session.platform === resource.platform,
          ) === true
        );
      case "url":
        return isCurrent() && isWebUrl(resource.url);
      case "pull-request":
        return (
          appAtomRegistry.get(
            environmentThreadDetails.quietThreadAtom(
              scopeThreadRef(
                resource.environmentId as EnvironmentId,
                resource.threadId as ThreadId,
              ),
            ),
          )?.projection.thread.projectId === resource.projectId
        );
      case "thread":
        return (
          resource.targetThreadId !== scope.threadId &&
          resourceAllowed({ ...resource, threadId: resource.targetThreadId })
        );
      case "diff":
      case "command":
      case "activity":
        return false;
    }
  };
  const openResource = useStableCallback(
    (resource: WorkspaceResource): ReturnType<WorkspacePanelProps["actions"]["openResource"]> => {
      if (!isCurrent()) return { status: "refused", reason: "inactive" };
      if (resource.kind === "runtime-request") return openRuntimeRequest(resource);
      if (!resourceAllowed(resource)) return { status: "refused", reason: "scope-mismatch" };
      if (!canOpenResource(resource)) return { status: "refused", reason: "unavailable" };
      const panels = useRightPanelStore.getState();
      const sourceRef = scopeThreadRef(
        resource.environmentId as EnvironmentId,
        resource.threadId as ThreadId,
      );
      const sourceStatus = appAtomRegistry.get(environmentThreadDetails.statusAtom(sourceRef));
      if (sourceStatus === "deleted") return { status: "refused", reason: "unavailable" };
      if (resource.kind === "file" && resource.threadId !== scope.threadId) {
        const result = sourceActions.openActivityFile(resource);
        return { status: "pending", result };
      }
      if (
        resource.threadId !== scope.threadId &&
        resource.kind !== "thread" &&
        resource.kind !== "url" &&
        resource.kind !== "pull-request"
      ) {
        panels.openThread(
          props.threadRef,
          sourceRef.threadId,
          selectActiveRightPanelSurface(panels.byThreadKey, props.threadRef)?.id,
        );
        return { status: "completed" };
      }
      switch (resource.kind) {
        case "file":
          if (!readEnvironmentScope(sourceRef.environmentId, AuthFilesystemReadScope))
            return { status: "refused", reason: "permission-denied" };
          panels.openFile(sourceRef, resource.path, resource.line);
          return { status: "completed" };
        case "preview": {
          if (!readEnvironmentScope(sourceRef.environmentId, AuthPreviewOperateScope))
            return { status: "refused", reason: "permission-denied" };
          if (!readThreadPreviewState(sourceRef).sessions[resource.tabId])
            return { status: "refused", reason: "unavailable" };
          panels.openBrowser(sourceRef, resource.tabId);
          return { status: "completed" };
        }
        case "device": {
          if (!readEnvironmentScope(sourceRef.environmentId, AuthOrchestrationOperateScope))
            return { status: "refused", reason: "permission-denied" };
          const state = AsyncResult.getOrElse(
            appAtomRegistry.get(
              deviceEnvironment.state({ environmentId: sourceRef.environmentId, input: {} }),
            ),
            () => null,
          );
          if (
            !state?.sessions.some(
              (session) =>
                session.threadId === sourceRef.threadId &&
                session.hostId === resource.hostId &&
                session.deviceId === resource.deviceId,
            )
          )
            return { status: "refused", reason: "unavailable" };
          panels.openDevice(sourceRef, resource);
          return { status: "completed" };
        }
        case "thread":
          if (!resourceAllowed({ ...resource, threadId: resource.targetThreadId }))
            return { status: "refused", reason: "scope-mismatch" };
          panels.openThread(
            props.threadRef,
            resource.targetThreadId as ThreadId,
            selectActiveRightPanelSurface(panels.byThreadKey, props.threadRef)?.id,
          );
          return { status: "completed" };
        case "pull-request":
          if (
            appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(sourceRef))?.projection
              .thread.projectId !== resource.projectId
          )
            return { status: "refused", reason: "scope-mismatch" };
          panels.openPullRequest(props.threadRef, resource);
          return { status: "completed" };
        case "url":
          if (!isWebUrl(resource.url)) return { status: "refused", reason: "unavailable" };
          void ensureLocalApi()
            .shell.openExternal(resource.url)
            .catch(() => undefined);
          return { status: "completed" };
        case "diff":
        case "command":
        case "activity":
          return { status: "refused", reason: "unavailable" };
      }
    },
  );
  const signalsAreCurrent = () =>
    isCurrent() &&
    readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
    readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
    readFeatureGeneration() === featureGeneration;
  const panelProps: WorkspacePanelProps = {
    scope,
    ...(projectNavigation && { projectNavigation }),
    ...(presentation && { presentation }),
    ...(props.entry.followActiveThread &&
      props.followSession && { followSession: props.followSession }),
    activity: owner.controller,
    parts: { ResourceView: WorkspaceResourceView, ActionButton: WorkspaceActionButton },
    actions: {
      attachObservation,
      openResource,
      canOpenResource,
      openSource,
    },
    labels: {
      agents: gt`Agents`,
      activity: gt`Activity`,
      follow: gt`Follow`,
      following: gt`Following`,
      pause: gt`Pause`,
      paused: gt`Paused`,
      resume: gt`Resume`,
      pin: gt`Pin`,
      pinned: gt`Pinned`,
      unpin: gt`Unpin`,
      attach: gt`Attach context`,
      attached: gt`Attached to draft`,
      attachUnavailable: gt`Context attachment unavailable`,
      open: gt`Open`,
      loading: gt`Loading…`,
      unavailable: gt`Unavailable`,
      disconnected: gt`Disconnected`,
      waiting: gt`Waiting for activity`,
      noTarget: gt`This activity has no resource to display`,
      truncated: gt`Showing recent activity`,
      newActivity: gt`New activity`,
    },
  };
  // Retained panel props must stop exposing signals as soon as the owner changes.
  Object.defineProperties(panelProps, {
    followFile: {
      enumerable: true,
      get: () =>
        props.entry.followActiveThread &&
        props.followSession &&
        canReadFiles &&
        canReadScreens &&
        signalsAreCurrent() &&
        readEnvironmentScope(environmentId, AuthFilesystemReadScope)
          ? followedFile(
              props.threadRef,
              props.entry.id,
              readThread(props.threadRef)?.thread.worktreePath ??
                readProject(scopeProjectRef(environmentId, props.projectId))?.workspaceRoot,
            )
          : undefined,
    },
    operatorPresence: {
      enumerable: true,
      get: () =>
        operatorPresence.read() === operatorPresence.value && signalsAreCurrent()
          ? operatorPresence.value
          : undefined,
    },
    operatorActivity: {
      enumerable: true,
      get: () => {
        const activity = operatorPresence.activity;
        if (!activity || operatorPresence.readActivity() !== activity || !signalsAreCurrent())
          return undefined;
        if (
          activity.path === undefined ||
          (canReadFiles && readEnvironmentScope(environmentId, AuthFilesystemReadScope))
        )
          return activity;
        const { path: _path, ...visible } = activity;
        return visible;
      },
    },
  });
  return (
    <WorkspaceHostContext
      value={{
        scope,
        connection,
        canCapture: canOperate && canReadScreens && connection !== null,
        canReadFiles,
        canReadScreens,
        captures,
        resourceAllowed,
      }}
    >
      <HostFeatureClientProvider pluginId={props.entry.pluginId} scope={scope}>
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          data-operator-activity="focused"
          data-operator-owner-thread-key={scopedThreadKey(props.threadRef)}
          data-operator-owner-project-id={props.projectId}
        >
          <WorkspacePanelSurface
            controls={pluginControls}
            registry={getUiComposition()}
            contributionId={props.entry.id}
            panelProps={panelProps}
            fallback={<PanelUnavailable />}
          />
        </div>
        <WorkspaceSourceDialog host={captures} />
      </HostFeatureClientProvider>
    </WorkspaceHostContext>
  );
}

export function HostWorkspacePanel(props: {
  readonly contributionId: string;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  /** Opaque continuity identity for one chat view, kept across thread changes. */
  readonly followSession?: object | undefined;
}) {
  const panels = useWorkspacePanels(useUiComposition());
  const entry = panels.find((candidate) => candidate.id === props.contributionId);
  const connection = Option.getOrNull(usePreparedConnection(props.threadRef.environmentId));
  const [generation, setGeneration] = useState({ connection, revision: 0 });
  if (generation.connection !== connection)
    setGeneration({ connection, revision: generation.revision + 1 });
  if (!entry) return <PanelUnavailable />;
  const scope = {
    environmentId: props.threadRef.environmentId,
    threadId: props.threadRef.threadId,
    projectId: props.projectId,
  };
  return (
    <WorkspacePanelInstance
      key={JSON.stringify([
        scope,
        props.contributionId,
        entry.instanceId,
        generation.revision,
        props.composerDraftTarget,
      ])}
      {...props}
      entry={entry}
      scope={scope}
      connection={connection}
    />
  );
}

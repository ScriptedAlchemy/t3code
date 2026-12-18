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
  ChatAttachmentId,
  RuntimeRequestId,
  ThreadId,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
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
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { isWebUrl } from "~/browser/webUrl";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { HostFeatureClientProvider } from "~/federation/featureClient";
import {
  getUiComposition,
  readProjectWorkerExecutionEvidence,
  useUiComposition,
} from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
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
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { followedFile } from "./useFollowWorkspacePanel";
import { useOperatorPresenceSnapshot } from "./useOperatorPresence";
import { useProjectNavigation } from "./useProjectNavigation";
import { createWorkspaceSourceAction } from "./workspaceSource";
import { WorkspaceResourceView } from "./WorkspaceResourceView";
import { WorkspaceHostContext } from "./workspaceHostContext";
import { createWorkspaceObservationOwner } from "./workspaceObservations";
import {
  focusRuntimeRequest,
  readRuntimeRequestSession,
  revealProjectRuntimeRequest,
  workspaceRuntimeRequestGeneration,
  type RuntimeRequestResource,
} from "./workspaceRuntimeRequests";

const isThreadId = Schema.is(ThreadId);
const isRuntimeRequestId = Schema.is(RuntimeRequestId);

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
  const projectEvidence = readProjectWorkerExecutionEvidence(props.entry.instanceId);
  const featureGeneration = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => workspaceRuntimeRequestGeneration(config, scope, props.entry),
  );
  const projectGeneration = projectEvidence === undefined ? null : featureGeneration;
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
      captures.dispose();
      owner.dispose();
    };
  }, [owner, captures, navigation]);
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
  const canLoadProjectRequest = (target: ScopedThreadRef, inActivity: boolean) => {
    if (!inActivity) return true;
    const status = readThreadStatus(target);
    return status !== "deleted" && status !== "live";
  };
  const resolveRequest = (
    resource: RuntimeRequestResource,
    sourceThreadIds = activitySources(),
  ) => {
    const source = scopeThreadRef(environmentId, resource.threadId as ThreadId);
    return resolveWorkspaceRuntimeRequest({
      scope,
      resource,
      sourceThreadIds,
      root: readThread(props.threadRef),
      rootStatus: readThreadStatus(props.threadRef),
      owner: readThread(source),
      ownerStatus: readThreadStatus(source),
    });
  };
  const projectRootIsLive = () => {
    const root = readThread(props.threadRef)?.thread;
    const project = readProject(scopeProjectRef(environmentId, props.projectId));
    return (
      project !== null &&
      (project.archivedAt == null || projectEvidence?.includeArchived === true) &&
      readThreadStatus(props.threadRef) === "live" &&
      root?.id === scope.threadId &&
      root.projectId === scope.projectId &&
      root.deletedAt === null
    );
  };
  const router = useRouter();
  const projectNavigation = useProjectNavigation({
    entry: props.entry,
    scope: {
      environmentId,
      projectId: props.projectId,
      threadId: props.threadRef.threadId,
    },
    originIsCurrent: () => isCurrent() && projectRootIsLive(),
    subscribeOrigin: (listener) => {
      const stopStatus = appAtomRegistry.subscribe(
        environmentThreadDetails.statusAtom(props.threadRef),
        listener,
      );
      const stopThread = appAtomRegistry.subscribe(
        environmentThreadDetails.quietThreadAtom(props.threadRef),
        listener,
      );
      return () => {
        stopStatus();
        stopThread();
      };
    },
  });
  const sourceActions = createWorkspaceSourceAction({
    environmentId,
    projectId: props.projectId,
    entry: props.entry,
    hostIsCurrent,
    originIsCurrent: captures.isActive,
    allowed: (target) => projectRootIsLive() && activitySources().includes(target.threadId),
    navigation: () => navigation,
    parent: props.threadRef,
    view,
    destination: (target) => {
      if (target.threadId === props.threadRef.threadId) return;
      const panels = useRightPanelStore.getState();
      const origin = selectActiveRightPanelSurface(panels.byThreadKey, props.threadRef);
      const location = router.history.location;
      const revision = panels.getUserActionRevision(props.threadRef) + 1;
      return {
        reveal: () => panels.openThread(props.threadRef, target.threadId, origin?.id),
        isCurrent: () => {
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
        },
        onUnavailable: () => {
          if (origin) panels.activateSurface(props.threadRef, origin.id);
          toastManager.add({ type: "error", title: gt`Unavailable` });
        },
      };
    },
  });
  const revealRequest = (
    target: ScopedThreadRef,
    request: NonNullable<ReturnType<typeof resolveWorkspaceRuntimeRequest>>,
    projectIsCurrent?: () => boolean,
  ) => {
    const panels = useRightPanelStore.getState();
    const origin = selectActiveRightPanelSurface(panels.byThreadKey, props.threadRef);
    const ownThread = target.threadId === props.threadRef.threadId;
    const popout = threadPopoutWindow(target);
    const destinationWindow = ownThread ? view : (popout ?? window);
    const inPanel = !ownThread && !popout && view === window;
    return focusRuntimeRequest({
      target,
      request,
      otherWindow: destinationWindow !== view,
      inPanel,
      document: destinationWindow.document,
      open: () => {
        if (ownThread) panels.close(props.threadRef);
        else if (popout) revealThreadPopout(target);
        else if (inPanel) panels.openThread(props.threadRef, target.threadId, origin?.id);
        else
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(target),
          });
      },
      isAvailable: () =>
        hostIsCurrent() &&
        readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
        (projectIsCurrent?.() ?? true) &&
        resolveRequest(
          { kind: "runtime-request", ...target, requestId: request.id },
          projectIsCurrent ? [target.threadId] : activitySources(),
        ) !== null,
      onUnavailable: () => {
        if (origin && (ownThread || inPanel)) panels.activateSurface(props.threadRef, origin.id);
        toastManager.add({ type: "error", title: gt`Unavailable` });
      },
    });
  };
  const openRuntimeRequest = (
    resource: RuntimeRequestResource,
  ): ReturnType<WorkspacePanelProps["actions"]["openResource"]> => {
    navigation.current?.abort();
    const { environmentId: requestedEnvironmentId, threadId, requestId } = resource;
    if (requestedEnvironmentId !== environmentId)
      return { status: "refused", reason: "scope-mismatch" };
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
      return { status: "refused", reason: "permission-denied" };
    if (!isThreadId(threadId) || !isRuntimeRequestId(requestId))
      return { status: "refused", reason: "unavailable" };
    const target = scopeThreadRef(environmentId, threadId);
    const destination = { kind: "runtime-request", ...target, requestId } as const;
    const inActivity = activitySources().includes(threadId);
    const request = inActivity ? resolveRequest(destination) : null;
    if (request !== null) return { status: "pending", result: revealRequest(target, request) };
    if (projectEvidence === undefined || !canLoadProjectRequest(target, inActivity)) {
      return {
        status: "refused",
        reason: inActivity ? "unavailable" : "scope-mismatch",
      };
    }
    const readGeneration = () =>
      workspaceRuntimeRequestGeneration(
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
        scope,
        props.entry,
      );
    const generation = readGeneration();
    const session = readRuntimeRequestSession(environmentId);
    if (generation === null || session === null || !projectRootIsLive())
      return { status: "refused", reason: "unavailable" };

    const controller = new AbortController();
    navigation.current = controller;
    const projectIsCurrent = () =>
      readRuntimeRequestSession(environmentId) === session &&
      readGeneration() === generation &&
      projectRootIsLive();
    const navigationIsCurrent = () =>
      !controller.signal.aborted &&
      isCurrent() &&
      readEnvironmentScope(environmentId, AuthOrchestrationReadScope) &&
      projectIsCurrent();
    let focused: Promise<WorkspaceActionResult> | undefined;
    const result = revealProjectRuntimeRequest({
      scope,
      resource: destination,
      root: props.threadRef,
      target,
      entry: props.entry,
      session,
      generation,
      isCurrent: navigationIsCurrent,
      reveal: (request, stillPending) => {
        focused = revealRequest(target, request, () => projectIsCurrent() && stillPending());
      },
      signal: controller.signal,
    }).then((exit): WorkspaceActionResult | Promise<WorkspaceActionResult> => {
      if (navigation.current === controller) navigation.current = null;
      if (exit._tag === "Success" && exit.value && focused) return focused;
      if (!navigationIsCurrent()) return { status: "refused", reason: "inactive" };
      toastManager.add({ type: "error", title: gt`Unavailable` });
      return { status: "refused", reason: "unavailable" };
    });
    return { status: "pending", result };
  };
  const attachObservation = useStableCallback(
    (observation: WorkspaceObservation): WorkspaceActionResult => {
      if (!resourceAllowed(observation.resource))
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
          readEnvironmentScope(props.threadRef.environmentId, AuthOrchestrationOperateScope) &&
          (!(observation.resource.kind === "preview" || observation.resource.kind === "device") ||
            readEnvironmentScope(props.threadRef.environmentId, AuthOrchestrationReadScope)) &&
          (observation.resource.kind !== "file" ||
            readEnvironmentScope(props.threadRef.environmentId, AuthFilesystemReadScope)),
        resourceAllowed,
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
      const name = `${observation.resource.kind}-${suffix}.txt`;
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
      const target = scopeThreadRef(environmentId, threadId);
      const inActivity = activitySources().includes(threadId);
      return (
        (inActivity && resolveRequest(resource) !== null) ||
        (projectGeneration !== null &&
          canLoadProjectRequest(target, inActivity) &&
          projectRootIsLive())
      );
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
        return isWebUrl(resource.url);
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
        panels.openThread(props.threadRef, sourceRef.threadId);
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
          panels.openThread(props.threadRef, resource.targetThreadId as ThreadId);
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
    workspaceRuntimeRequestGeneration(
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      scope,
      props.entry,
    ) === featureGeneration;
  const panelProps: WorkspacePanelProps = {
    ...(props.entry.followActiveThread &&
      props.followSession && { followSession: props.followSession }),
    scope,
    ...(projectNavigation && { projectNavigation }),
    activity: owner.controller,
    parts: { ResourceView: WorkspaceResourceView, ActionButton: WorkspaceActionButton },
    actions: {
      attachObservation,
      openResource,
      canOpenResource,
      openSource: sourceActions.openSource,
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
        canCapture: canOperate && connection !== null,
        canReadFiles,
        canReadScreens,
        captures,
        resourceAllowed,
      }}
    >
      <HostFeatureClientProvider scope={scope}>
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          data-operator-activity="focused"
          data-operator-owner-thread-key={scopedThreadKey(props.threadRef)}
          data-operator-owner-project-id={props.projectId}
        >
          <WorkspacePanelSurface
            registry={getUiComposition()}
            contributionId={props.entry.id}
            panelProps={panelProps}
            fallback={<PanelUnavailable />}
          />
        </div>
      </HostFeatureClientProvider>
    </WorkspaceHostContext>
  );
}

export function HostWorkspacePanel(props: {
  readonly contributionId: string;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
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

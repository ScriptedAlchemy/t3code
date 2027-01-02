import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import { workspaceObservationAttachment } from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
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
  type ActivityScope,
  type WorkspaceActionResult,
  type WorkspaceObservation,
  type WorkspacePanelProps,
  type WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";
import { shallow } from "zustand/shallow";

import { isWebUrl } from "@t3tools/shared/url";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { getUiComposition } from "~/federation/uiComposition";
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
import { openLinkedThread } from "~/state/linkedThreadView";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import {
  environmentSession,
  readEnvironmentScope,
  readPreparedConnection,
  sessionHasScope,
  useEnvironmentScope,
} from "~/state/session";
import { workspaceActivityAtom } from "~/state/workspaceActivity";
import { revealThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { whenSideThreadShown } from "../chat/sideThreadShown";
import { toastManager } from "../ui/toast";
import { useOperatorPresenceSnapshot } from "./useOperatorPresence";
import type { AdmitProject } from "./useProjectNavigation";
import { followedFile } from "./useFollowWorkspacePanel";
import { isRegistered, type RegisteredSurface } from "./registration";
import { createWorkspaceSourceAction, openSourceAcrossProjects } from "./workspaceSource";
import { supersedePendingSource } from "./WorkspaceSourceDialog";
import { WorkspaceResourceView } from "./WorkspaceResourceView";
import { useWorkspaceLabels, WorkspaceActionButton } from "./workspacePanelParts";
import type { WorkspaceHost } from "./workspaceHostContext";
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

const workspaceRemoteChildrenAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(key);
    if (ref === null || get(environmentThreadDetails.statusAtom(ref)) === "deleted") return [];
    const parent = get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
    if (!parent || parent.thread.deletedAt !== null) return [];
    const viaEnvironmentId = ref.environmentId;
    return parent.subagents.flatMap(({ remoteChild, title }) => {
      if (!remoteChild || remoteChild.environmentId === viaEnvironmentId) return [];
      const { environmentId } = remoteChild;
      const direct =
        get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected" &&
        sessionHasScope(
          get(environmentSession.sessionStateAtom(environmentId)),
          AuthOrchestrationReadScope,
        );
      const names =
        !direct &&
        offersLinkedEnvironments(get(serverEnvironment.configValueAtom(viaEnvironmentId)))
          ? get(peerLinkEnvironment.names({ environmentId: viaEnvironmentId, input: {} }))
          : null;
      const link =
        names?._tag === "Success"
          ? names.value.links.find((link) => link.environmentId === environmentId)
          : undefined;
      const mode = resolveLinkedThreadOpen({
        environmentId,
        viaEnvironmentId,
        own: direct ? { connected: true } : undefined,
        linked: link !== undefined,
      });
      return mode === "unavailable"
        ? []
        : [
            {
              mode,
              target: {
                ...remoteChild,
                viaEnvironmentId,
                label: link?.label ?? remoteChild.label,
                title,
              },
            },
          ];
    });
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`workspace-remote-children:${key}`)),
);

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

/** What a surface keeps while one thread is in hand: its activity, captures and open requests. */
export function useThreadSession(host: {
  readonly entry: RegisteredSurface;
  readonly scope: ActivityScope;
  readonly connection: object | null;
}) {
  const gt = useGT();
  const activityKey = JSON.stringify([
    host.scope,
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
  const key = {
    environmentId: host.scope.environmentId,
    projectId: host.scope.projectId,
    threadId: host.scope.threadId,
    instanceId: host.entry.instanceId,
    connection: host.connection,
  };
  const open = () => ({
    key,
    controller: createActivityController(activity),
    captures: createWorkspaceObservationOwner(host.scope),
  });
  // A view stays mounted while its thread changes, so the session starts over in place.
  const [session, setSession] = useState(open);
  if (!shallow(session.key, key)) setSession(open());
  const { controller, captures } = session;
  const navigation = useRef<AbortController | null>(null);
  const requestLookup = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the external controller and capture owner for this scope, connection generation and plugin registration
  useLayoutEffect(() => {
    controller.resume();
    captures.resume();
    return () => {
      navigation.current?.abort();
      requestLookup.current?.abort();
      captures.dispose();
      controller.dispose();
    };
  }, [controller, captures, navigation, requestLookup]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the canonical atom snapshot to the plugin's external-store subscription
  useLayoutEffect(() => {
    controller.resume();
    controller.publish(activity);
  }, [controller, activity]);
  return {
    activityKey,
    activityState,
    controller,
    captures,
    navigation,
    /** A lookup ends with this session, unlike the focus of a request it already found. */
    startLookup: (lookup: AbortController) => {
      requestLookup.current = lookup;
    },
    endLookup: (lookup: AbortController) => {
      if (requestLookup.current === lookup) requestLookup.current = null;
    },
  };
}

interface ThreadToolsHost {
  readonly entry: RegisteredSurface;
  readonly session: ReturnType<typeof useThreadSession>;
  readonly scope: ActivityScope;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly connection: object | null;
  /** The surface goes along with the user's thread, so it hears which file it displaced. */
  readonly followsThread: boolean;
  readonly admitProject: AdmitProject;
  /** Puts this thread's own chat on screen, to answer one of its requests. */
  readonly uncoverChat: () => void;
  /** Opens another thread's request. Without it the request opens in that thread's side tab. */
  readonly openOtherRequest?: (resource: RuntimeRequestResource) => Promise<WorkspaceActionResult>;
}

/**
 * What a plugin surface may do with the thread in hand: its activity, resources, captures and the
 * user's signals. A workspace panel and a screen's live view both use this one implementation.
 */
export function useThreadTools(host: ThreadToolsHost) {
  const gt = useGT();
  const labels = useWorkspaceLabels();
  const view = useOwnerWindow();
  const navigate = useNavigate();
  const { activityKey, activityState, controller, captures, navigation, startLookup, endLookup } =
    host.session;
  const activity = activityState.snapshot;
  const { admitProject } = host;
  const canOperate = useEnvironmentScope(
    host.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const canReadFiles = useEnvironmentScope(host.threadRef.environmentId, AuthFilesystemReadScope);
  const canReadScreens = useEnvironmentScope(
    host.threadRef.environmentId,
    AuthOrchestrationReadScope,
  );
  const canControlPreview = useEnvironmentScope(
    host.threadRef.environmentId,
    AuthPreviewOperateScope,
  );
  const connection = host.connection;
  const scope = host.scope;
  const { environmentId } = host.threadRef;
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const featureGeneration = useAtomValue(configAtom, (config) =>
    workspaceRuntimeRequestGeneration(config, scope, host.entry),
  );
  const readFeatureGeneration = () =>
    workspaceRuntimeRequestGeneration(appAtomRegistry.get(configAtom), scope, host.entry);
  const projectEvidence = (config: ServerConfig | null) =>
    config?.featurePlugins?.find((plugin) => plugin.pluginId === host.entry.pluginId)
      ?.projectExecutionEvidence;
  const projectRequestEvidence = useAtomValue(configAtom, projectEvidence);
  const operatorPresence = useOperatorPresenceSnapshot(
    view,
    host.threadRef,
    host.projectId,
    connection !== null && canReadScreens && canOperate && activity.actors.length > 0
      ? featureGeneration
      : null,
  );
  const resourceAllowed = (resource: WorkspaceResource) => {
    if (resource.environmentId !== scope.environmentId) return false;
    return activityState.sourceThreadIds.includes(resource.threadId);
  };
  const registry = getUiComposition();
  const hostIsCurrent = () =>
    connection !== null &&
    readPreparedConnection(environmentId) === connection &&
    getUiComposition() === registry &&
    isRegistered(registry, host.entry);
  const isCurrent = () => captures.isActive() && hostIsCurrent();
  const remoteChildrenAtom = workspaceRemoteChildrenAtom(scopedThreadKey(host.threadRef));
  const remoteChildren = useAtomValue(remoteChildrenAtom);
  const remoteThreadDestination = (
    resource: Extract<WorkspaceResource, { kind: "thread" }>,
    children: typeof remoteChildren,
  ) => {
    if (
      resource.environmentId !== environmentId ||
      resource.threadId !== scope.threadId ||
      scope.threadId !== host.threadRef.threadId ||
      !isCurrent() ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    ) {
      return undefined;
    }
    return children.find(
      ({ target }) =>
        target.environmentId === resource.targetEnvironmentId &&
        target.threadId === resource.targetThreadId,
    );
  };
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
      root: readThread(host.threadRef),
      rootStatus: readThreadStatus(host.threadRef),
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
    const root = readThread(host.threadRef)?.thread;
    const project = readProject(scopeProjectRef(environmentId, host.projectId));
    return (
      project !== null &&
      (project.archivedAt == null || includeArchived) &&
      isThreadConnected(readThreadStatus(host.threadRef)) &&
      root?.id === scope.threadId &&
      root.projectId === scope.projectId &&
      root.deletedAt === null
    );
  };
  const router = useRouter();
  const navigationKey = `${host.entry.instanceId}:${scopedThreadKey(host.threadRef)}`;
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
    projectId: host.projectId,
    entry: host.entry,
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
    parent: host.threadRef,
    destination: (target) => {
      if (target.threadId === host.threadRef.threadId) return;
      const panels = useRightPanelStore.getState();
      const origin = selectActiveRightPanelSurface(panels.byThreadKey, host.threadRef);
      const location = router.history.location;
      const revision = panels.getUserActionRevision(host.threadRef) + 1;
      const isCurrent = () => {
        const active = selectActiveRightPanelSurface(
          useRightPanelStore.getState().byThreadKey,
          host.threadRef,
        );
        return (
          router.history.location === location &&
          panels.getUserActionRevision(host.threadRef) === revision &&
          active?.kind === "thread" &&
          active.threadId === target.threadId
        );
      };
      return {
        reveal: () => panels.openThread(host.threadRef, target.threadId, origin?.id),
        isCurrent,
        // Report the failure even after the dialog returned to the origin, but only move
        // the panel back while it still shows the side chat this request opened.
        onUnavailable: () => {
          if (origin && isCurrent()) panels.activateSurface(host.threadRef, origin.id);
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
    const origin = selectActiveRightPanelSurface(panels.byThreadKey, host.threadRef);
    const ownThread = target.threadId === host.threadRef.threadId;
    const popout = threadPopoutWindow(target);
    const destination = requestDestination({ ownThread, popout, view, mainWindow: window });
    const generation = readFeatureGeneration();
    const session = readRuntimeRequestSession(environmentId);
    if (session === null) return Promise.resolve({ status: "refused", reason: "inactive" });
    const location = router.history.location;
    let panelRevision = panels.getUserActionRevision(host.threadRef);
    const usesPanel = ownThread || destination.inPanel;
    const ownsPanel = () =>
      router.history.location === location &&
      panels.getUserActionRevision(host.threadRef) === panelRevision;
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
        if (ownThread) host.uncoverChat();
        else if (popout) revealThreadPopout(target);
        else if (!destination.inPanel)
          return navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(target),
          });
        else panels.openThread(host.threadRef, target.threadId, origin?.id, isTyping());
        panelRevision = panels.getUserActionRevision(host.threadRef);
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
        if (origin && usesPanel) panels.activateSurface(host.threadRef, origin.id);
        toastManager.add({ type: "error", title: gt`Unavailable` });
      },
    });
  };
  /** Admission of the project a request names when that is not the panel's own. */
  const otherProject = ({ projectId }: RuntimeRequestResource) =>
    projectId === undefined || projectId === host.projectId ? undefined : admitProject(projectId);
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
    if (host.openOtherRequest && threadId !== host.threadRef.threadId)
      return { status: "pending", result: host.openOtherRequest(resource) };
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
    const revision = panels.getUserActionRevision(host.threadRef);
    const { controller, isTyping, finish } = claimRequestNavigation();
    startLookup(controller);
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
      panels.getUserActionRevision(host.threadRef) === revision;
    const clearLookup = () => endLookup(controller);
    const result = revealProjectRuntimeRequest({
      projectId: other?.projectId ?? host.projectId,
      sourceProjectId: host.projectId,
      target,
      requestId,
      entry: host.entry,
      sourceThreadId: host.threadRef.threadId,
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
        appAtomRegistry.get(environmentThreadDetails.statusAtom(host.threadRef)) === "deleted"
      ) {
        return { status: "refused", reason: "unavailable" };
      }
      const currentConnection = readPreparedConnection(host.threadRef.environmentId);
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
        const added = useComposerDraftStore.getState().addImages(host.composerDraftTarget, [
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
      const { name, body } = workspaceObservationAttachment({
        id: capture.observation.id,
        label: capture.observation.label,
        resource: observation.resource,
        text: capture.text,
        suffix: capture.truncated ? gt`Excerpt` : gt`Context`,
      });
      const file = new File([body], name, { type: "text/plain" });
      const id = ChatAttachmentId.make(randomUUID());
      const added = useComposerDraftStore.getState().addFiles(
        host.composerDraftTarget,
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
    if (resource.kind === "thread" && resource.targetEnvironmentId !== undefined) {
      return remoteThreadDestination(resource, remoteChildren) !== undefined;
    }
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
              deviceEnvironment.state({ environmentId: host.threadRef.environmentId, input: {} }),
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
      if (resource.kind === "thread" && resource.targetEnvironmentId !== undefined) {
        const destination = remoteThreadDestination(
          resource,
          appAtomRegistry.get(remoteChildrenAtom),
        );
        if (!destination) return { status: "refused", reason: "unavailable" };
        openLinkedThread({ ...destination, panelRef: host.threadRef, intent: "primary", navigate });
        return { status: "completed" };
      }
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
          host.threadRef,
          sourceRef.threadId,
          selectActiveRightPanelSurface(panels.byThreadKey, host.threadRef)?.id,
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
            host.threadRef,
            resource.targetThreadId as ThreadId,
            selectActiveRightPanelSurface(panels.byThreadKey, host.threadRef)?.id,
          );
          return { status: "completed" };
        case "pull-request":
          if (
            appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(sourceRef))?.projection
              .thread.projectId !== resource.projectId
          )
            return { status: "refused", reason: "scope-mismatch" };
          panels.openPullRequest(host.threadRef, resource);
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
  // Props a plugin retains must stop exposing signals as soon as the owner changes.
  const signals = {
    followFile: {
      enumerable: true,
      get: () =>
        host.followsThread &&
        canReadFiles &&
        canReadScreens &&
        signalsAreCurrent() &&
        readEnvironmentScope(environmentId, AuthFilesystemReadScope)
          ? followedFile(
              host.threadRef,
              host.entry.id,
              readThread(host.threadRef)?.thread.worktreePath ??
                readProject(scopeProjectRef(environmentId, host.projectId))?.workspaceRoot,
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
  } satisfies PropertyDescriptorMap;
  return {
    props: {
      scope,
      activity: controller.controller,
      parts: { ResourceView: WorkspaceResourceView, ActionButton: WorkspaceActionButton },
      actions: { attachObservation, openResource, canOpenResource, openSource },
      labels,
    } satisfies Pick<WorkspacePanelProps, "scope" | "activity" | "parts" | "actions" | "labels">,
    signals,
    /** What the host's own resource view reads. */
    resources: {
      scope,
      connection,
      canCapture: canOperate && canReadScreens && connection !== null,
      canReadFiles,
      canReadScreens,
      captures,
      resourceAllowed,
    } satisfies WorkspaceHost,
  };
}

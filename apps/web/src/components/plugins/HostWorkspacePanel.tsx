import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveWorkspaceRuntimeRequest } from "@t3tools/client-runtime/state/plugin-activity";
import { pendingRequestNavigationAtom } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  ChatAttachmentId,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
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
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useLayoutEffect, useState } from "react";

import { isWebUrl } from "~/browser/webUrl";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { HostFeatureClientProvider } from "~/federation/featureClient";
import { getUiComposition } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { ensureLocalApi } from "~/localApi";
import { readThreadPreviewState } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { deviceEnvironment } from "~/state/device";
import { environmentThreadDetails } from "~/state/threads";
import {
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentScope,
  usePreparedConnection,
} from "~/state/session";
import { workspaceActivityAtom } from "~/state/workspaceActivity";
import { Button } from "../ui/button";
import { WorkspaceResourceView } from "./WorkspaceResourceView";
import { WorkspaceHostContext } from "./workspaceHostContext";
import { createWorkspaceObservationOwner } from "./workspaceObservations";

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
  readonly contributionId: string;
  readonly scope: ActivityScope;
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly connection: object | null;
}) {
  const gt = useGT();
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the external controller and capture owner for this scope, connection generation and plugin registration
  useLayoutEffect(() => {
    owner.resume();
    captures.resume();
    return () => {
      captures.dispose();
      owner.dispose();
    };
  }, [owner, captures]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the canonical atom snapshot to the plugin's external-store subscription
  useLayoutEffect(() => {
    owner.resume();
    owner.publish(activity);
  }, [owner, activity]);
  const resourceAllowed = (resource: WorkspaceResource) => {
    if (resource.environmentId !== scope.environmentId) return false;
    return activityState.sourceThreadIds.includes(resource.threadId);
  };
  const isCurrent = () =>
    captures.isActive() &&
    connection !== null &&
    readPreparedConnection(props.threadRef.environmentId) === connection;
  const resolveRuntimeRequest = (
    resource: Extract<WorkspaceResource, { kind: "runtime-request" }>,
  ) => {
    if (
      !isCurrent() ||
      !readEnvironmentScope(props.threadRef.environmentId, AuthOrchestrationReadScope)
    )
      return null;
    const source = scopeThreadRef(props.threadRef.environmentId, resource.threadId as ThreadId);
    return resolveWorkspaceRuntimeRequest({
      scope,
      resource,
      sourceThreadIds: appAtomRegistry.get(workspaceActivityAtom(activityKey)).sourceThreadIds,
      root:
        appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(props.threadRef))
          ?.projection ?? null,
      rootStatus: appAtomRegistry.get(environmentThreadDetails.statusAtom(props.threadRef)),
      owner:
        appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(source))?.projection ?? null,
      ownerStatus: appAtomRegistry.get(environmentThreadDetails.statusAtom(source)),
    });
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
    if (!connection || !resourceAllowed(resource)) return false;
    switch (resource.kind) {
      case "file":
        return canReadFiles;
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
      case "runtime-request":
        return resolveRuntimeRequest(resource) !== null;
      case "diff":
      case "command":
      case "activity":
        return false;
    }
  };
  const openResource = useStableCallback((resource: WorkspaceResource): WorkspaceActionResult => {
    if (!isCurrent()) return { status: "refused", reason: "inactive" };
    if (!resourceAllowed(resource)) return { status: "refused", reason: "scope-mismatch" };
    if (resource.kind === "runtime-request") {
      if (!readEnvironmentScope(props.threadRef.environmentId, AuthOrchestrationReadScope))
        return { status: "refused", reason: "permission-denied" };
      const request = resolveRuntimeRequest(resource);
      if (request === null) return { status: "refused", reason: "unavailable" };
      const target = scopeThreadRef(props.threadRef.environmentId, resource.threadId as ThreadId);
      appAtomRegistry.set(pendingRequestNavigationAtom, { ...target, requestId: request.id });
      const panels = useRightPanelStore.getState();
      const ownThread = target.threadId === props.threadRef.threadId;
      if (ownThread) panels.close(props.threadRef);
      else panels.openThread(props.threadRef, target.threadId);
      const selector = `[data-runtime-request-id="${CSS.escape(request.id)}"]`;
      requestWorkspaceFocus({
        area: ownThread ? (request.kind === "user_input" ? "composer" : "conversation") : "panel",
        selector: ownThread
          ? selector
          : `[data-side-chat-pane="${CSS.escape(target.threadId)}"] ${selector}`,
      });
      return { status: "completed" };
    }
    if (!canOpenResource(resource)) return { status: "refused", reason: "unavailable" };
    const panels = useRightPanelStore.getState();
    const sourceRef = scopeThreadRef(
      resource.environmentId as EnvironmentId,
      resource.threadId as ThreadId,
    );
    const sourceStatus = appAtomRegistry.get(environmentThreadDetails.statusAtom(sourceRef));
    if (sourceStatus === "deleted") return { status: "refused", reason: "unavailable" };
    // Ordinary file/browser tabs resolve their workspace from the owning ChatView.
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
  });
  const panelProps: WorkspacePanelProps = {
    scope,
    activity: owner.controller,
    parts: { ResourceView: WorkspaceResourceView, ActionButton: WorkspaceActionButton },
    actions: { attachObservation, openResource, canOpenResource },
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
        <WorkspacePanelSurface
          registry={getUiComposition()}
          contributionId={props.contributionId}
          panelProps={panelProps}
          fallback={<PanelUnavailable />}
        />
      </HostFeatureClientProvider>
    </WorkspaceHostContext>
  );
}

export function HostWorkspacePanel(props: {
  readonly contributionId: string;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
}) {
  const panels = useWorkspacePanels(getUiComposition());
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
      scope={scope}
      connection={connection}
    />
  );
}

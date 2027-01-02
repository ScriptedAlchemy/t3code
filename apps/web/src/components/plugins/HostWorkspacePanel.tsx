import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  WorkspacePanelSurface,
  useWorkspacePanels,
  type ActivityScope,
  type WorkspacePanelProps,
} from "@t3tools/plugin-api/ui";
import type { RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import { T } from "gt-react";
import { useState } from "react";

import type { DraftId } from "~/composerDraftStore";
import { HostFeatureClientProvider } from "~/federation/featureClient";
import { getUiComposition, useUiComposition } from "~/federation/uiComposition";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useRightPanelStore } from "~/rightPanelStore";
import { usePreparedConnection } from "~/state/session";
import { pluginControls } from "./PluginControls";
import { usePluginPresentation } from "./pluginPresentation";
import { PluginStopped } from "./PluginStatus";
import { useProjectNavigation } from "./useProjectNavigation";
import { useThreadSession, useThreadTools } from "./useThreadTools";
import { WorkspaceSourceDialog } from "./WorkspaceSourceDialog";
import { WorkspaceHostContext } from "./workspaceHostContext";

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
  const { entry, scope } = props;
  const view = useOwnerWindow();
  // A renderer cannot follow its canvas into another window's document.
  const presentation = usePluginPresentation(
    view === window ? entry : undefined,
    scope.environmentId,
  );
  const session = useThreadSession(props);
  const { captures } = session;
  const { projectNavigation, admitProject } = useProjectNavigation({
    entry,
    scope,
    originIsCurrent: captures.isActive,
  });
  const followSession = entry.followActiveThread ? props.followSession : undefined;
  const thread = useThreadTools({
    ...props,
    session,
    admitProject,
    followsThread: followSession !== undefined,
    uncoverChat: () => useRightPanelStore.getState().close(props.threadRef),
  });
  const panelProps: WorkspacePanelProps = {
    ...(projectNavigation && { projectNavigation }),
    ...(presentation && { presentation }),
    ...(followSession && { followSession }),
    ...thread.props,
  };
  Object.defineProperties(panelProps, thread.signals);
  return (
    <WorkspaceHostContext value={thread.resources}>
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
            renderStopped={(again) => <PluginStopped name={props.entry.title} onRetry={again} />}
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

import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type ProjectId,
  type ProjectReadFileResult,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { UiViewSurface, type UiViewIdentity, type UiViewName } from "@t3tools/plugin-api/ui";
import { isHostPath } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { HostFeatureClientProvider } from "~/federation/featureClient";
import { useUiComposition } from "~/federation/uiComposition";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { livePluginWorktree } from "./pluginPageNavigation";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

const noThread = Atom.make(null);

/** Both surfaces receive the saved workspace file, so they share one admission. */
const isSavedSourceSurface = (surface: UiViewName) =>
  surface === "file.preview" || surface === "file.preview.actions";

interface SourceActionsProps {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly savedFile: ProjectReadFileResult;
  readonly revealLine: number | null;
  readonly workspaceRevision: string | null;
}

export function WorkspaceSourceActions(props: SourceActionsProps) {
  const registry = useUiComposition();
  const { views } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  if (!views.some((view) => isSavedSourceSurface(view.surface))) return null;
  return <RegisteredSourceActions registry={registry} views={views} {...props} />;
}

function RegisteredSourceActions({
  registry,
  views,
  threadRef,
  projectId,
  cwd,
  savedFile,
  revealLine,
  workspaceRevision,
}: SourceActionsProps & {
  readonly registry: ComposerUiRegistry;
  readonly views: ReturnType<ComposerUiRegistry["getSnapshot"]>["views"];
}) {
  const { environmentId } = threadRef;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const connected = useAtomValue(environmentSession.transportSessionAtom(environmentId), (value) =>
    Option.isSome(AsyncResult.getOrElse(value, () => Option.none())),
  );
  const project = useProject({ environmentId, projectId });
  const thread = useQuietThreadShell(threadRef);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const scope = { ...threadRef, projectId };
  const worktree = useAtomValue(
    connected && canRead && canReadFiles ? environmentThreadDetails.stateAtom(threadRef) : noThread,
    (state) => livePluginWorktree(state, scope, thread),
  );
  const allowView = (view: UiViewIdentity) =>
    workspaceRuntimeRequestGeneration(config, { environmentId }, view) !== null;
  if (
    !views.some((view) => isSavedSourceSurface(view.surface) && allowView(view)) ||
    !connected ||
    !canRead ||
    !canReadFiles ||
    !project ||
    project.isScratch ||
    project.archivedAt != null ||
    worktree === undefined ||
    (worktree ?? project.workspaceRoot) !== cwd
  )
    return null;
  const { relativePath: path, contents, truncated, readOnly, exists } = savedFile;
  if (
    truncated ||
    readOnly ||
    exists === false ||
    isHostPath(path) ||
    /[\\:]/.test(path) ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    return null;
  return (
    <div className="shrink-0 empty:hidden">
      <HostFeatureClientProvider
        key={JSON.stringify([
          environmentId,
          projectId,
          project.createdAt,
          threadRef.threadId,
          cwd,
          path,
        ])}
        scope={scope}
      >
        <UiViewSurface
          registry={registry}
          allowView={allowView}
          surface="file.preview"
          scope={scope}
          data={{ path, text: contents, initialLine: revealLine }}
        />
        <UiViewSurface
          registry={registry}
          allowView={allowView}
          surface="file.preview.actions"
          scope={scope}
          data={{ path, text: contents, initialLine: revealLine, workspaceRevision }}
        />
      </HostFeatureClientProvider>
    </div>
  );
}

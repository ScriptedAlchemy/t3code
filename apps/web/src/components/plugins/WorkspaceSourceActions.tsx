import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import { isHostPath } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { ReactNode } from "react";

import { useProject, useQuietThreadShell } from "~/state/entities";
import { environmentSession, useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { ScopedHostView, useRegisteredView } from "./HostViewSurface";
import { livePluginWorktree } from "./pluginPageNavigation";

const noThread = Atom.make(null);

interface SavedSource {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly savedFile: ProjectReadFileResult;
  readonly revealLine: number | null;
}

export function WorkspaceSourceActions(
  props: SavedSource & { readonly workspaceRevision: string | null },
) {
  return (
    <>
      <WorkspaceSourceView source={props} surface="file.preview" contributionsOnly />
      <WorkspaceSourceView
        source={props}
        surface="file.preview.actions"
        workspaceRevision={props.workspaceRevision}
      />
    </>
  );
}

export function WorkspaceSourceView(props: {
  readonly source: SavedSource | null;
  readonly surface: "file.preview" | "file.preview.actions";
  readonly workspaceRevision?: string | null;
  readonly contributionsOnly?: boolean | undefined;
  readonly children?: ReactNode;
}) {
  const registered = useRegisteredView(props.surface);
  return registered && props.source ? (
    <RegisteredSourceView {...props} source={props.source} />
  ) : (
    props.children
  );
}

function RegisteredSourceView({
  source: { threadRef, projectId, cwd, savedFile, revealLine },
  surface,
  workspaceRevision,
  contributionsOnly,
  children,
}: {
  readonly source: SavedSource;
  readonly surface: "file.preview" | "file.preview.actions";
  readonly workspaceRevision?: string | null;
  readonly contributionsOnly?: boolean | undefined;
  readonly children?: ReactNode;
}) {
  const { environmentId } = threadRef;
  const session = useAtomValue(environmentSession.transportSessionAtom(environmentId), (value) =>
    Option.getOrNull(AsyncResult.getOrElse(value, () => Option.none())),
  );
  const project = useProject({ environmentId, projectId });
  const thread = useQuietThreadShell(threadRef);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const scope = { ...threadRef, projectId };
  const worktree = useAtomValue(
    session && canRead && canReadFiles ? environmentThreadDetails.stateAtom(threadRef) : noThread,
    (state) => livePluginWorktree(state, scope, thread),
  );
  if (
    !session ||
    !canRead ||
    !canReadFiles ||
    !project ||
    project.isScratch ||
    project.archivedAt != null ||
    worktree === undefined ||
    (worktree ?? project.workspaceRoot) !== cwd
  )
    return children;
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
    return children;
  const data = { path, text: contents, initialLine: revealLine };
  const owner = JSON.stringify([
    environmentId,
    projectId,
    project.createdAt,
    threadRef.threadId,
    cwd,
    path,
  ]);
  if (surface === "file.preview.actions" || contributionsOnly) {
    return (
      <div className="shrink-0 empty:hidden">
        <ScopedHostView
          key={owner}
          surface={surface}
          scope={scope}
          contributionsOnly={contributionsOnly}
          data={{ ...data, workspaceRevision: workspaceRevision ?? null }}
        >
          {children}
        </ScopedHostView>
      </div>
    );
  }
  return (
    <ScopedHostView key={owner} surface={surface} scope={scope} data={data}>
      {children}
    </ScopedHostView>
  );
}

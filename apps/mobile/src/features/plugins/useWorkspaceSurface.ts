import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import type {
  WorkspacePanelServices,
  WorkspaceResourceDestination,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import type { WorkspacePanelMedia } from "@t3tools/client-runtime/pluginRuntime/workspacePanelMedia";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { workspaceActivityKey } from "@t3tools/client-runtime/state/workspace-activity";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";

import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { readThreadShell } from "../../state/entities";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useFeatureBridge } from "./useFeatureBridge";
import {
  attachWorkspaceContext,
  attachWorkspaceImage,
  readWorkspaceActivity,
  verifiedRevisions,
  workspaceActivityAtom,
  workspaceFiles,
  workspaceFrames,
} from "./workspacePanels";

/**
 * What a plugin surface beside one thread shows and may do: that thread's work, its composer, and
 * the client's own screens for what the surface opens. A workspace panel and a screen's live view
 * share it. `threadId` is empty without a thread.
 */
export function useWorkspaceSurface(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly threadId: string;
  /** The release the surface belongs to, or null while none is shown. */
  readonly release: { readonly pluginId: string; readonly releaseId: string } | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, projectId, threadId, release } = input;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const labels = {
    agent: gt`Agent`,
    fileChange: gt`File change`,
    fileSearch: gt`File search`,
    webSearch: gt`Web search`,
    command: gt`Command`,
    tool: gt`Tool`,
    checkpoint: gt`Checkpoint`,
  };
  const activity = useAtomValue(
    workspaceActivityAtom(workspaceActivityKey({ environmentId, projectId, threadId }, labels)),
  );
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  // Context goes to the thread's composer, as web's panel adds it to its draft.
  const attach =
    threadId !== "" && canOperate && canRead && maxUploadBytes !== undefined
      ? { maxBytes: clampFileAttachmentUploadBytes(maxUploadBytes) }
      : null;
  // The surface reads only its own plugin's operations, in this project.
  const bridge = useFeatureBridge(
    { environmentId, projectId, threadId: threadId === "" ? null : threadId },
    release ? [release] : [],
  );

  const open = (destination: WorkspaceResourceDestination) => {
    switch (destination.kind) {
      case "thread":
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: destination.environmentId,
            threadId: destination.threadId,
          }),
        );
        return true;
      case "pull-request":
        navigation.dispatch(
          StackActions.push("PullRequest", {
            environmentId: destination.environmentId,
            projectId: destination.projectId,
            repository: destination.repository,
            number: destination.number,
            ...(destination.host === undefined ? {} : { host: destination.host }),
          }),
        );
        return true;
      case "url":
        return tryOpenExternalUrl(destination.url);
      case "file":
        navigation.dispatch(
          StackActions.push("ThreadFile", {
            environmentId: destination.environmentId,
            threadId: destination.threadId,
            path: destination.path.split("/"),
            ...(destination.line === undefined ? {} : { line: String(destination.line) }),
          }),
        );
        return true;
      case "revision":
        navigation.dispatch(
          StackActions.push("WorkspaceRevision", {
            revisionId: verifiedRevisions.put(destination.revision),
          }),
        );
        return true;
    }
  };
  /** The checkout a thread of a project works in: its worktree, else that project's root. */
  const checkoutOf = (sourceThreadId: string, inProject = projectId) => {
    const thread = readThreadShell({
      environmentId,
      threadId: ThreadId.make(sourceThreadId),
    });
    if (thread === null || thread.projectId !== inProject) return null;
    const project = appAtomRegistry.get(
      environmentProjects.projectAtom({ environmentId, projectId: thread.projectId }),
    );
    return thread.worktreePath ?? project?.workspaceRoot ?? null;
  };

  const services = (media: WorkspacePanelMedia): WorkspacePanelServices => ({
    access: () => ({ sourceThreadIds: activity.sourceThreadIds, canReadFiles, attach }),
    open,
    isShown: () => navigation.isFocused(),
    media,
    readFile: async (resource, signal) => {
      const cwd = checkoutOf(resource.threadId);
      return cwd === null
        ? null
        : workspaceFiles.readFile({ environmentId, cwd, relativePath: resource.path }, signal);
    },
    readSource: async (location, signal) => {
      const cwd = checkoutOf(location.threadId, location.projectId);
      return cwd === null
        ? null
        : workspaceFiles.readSource({ environmentId, cwd, relativePath: location.path }, signal);
    },
    // The revision's thread must still work in this project, as web checks its checkout.
    readRevision: async (fields, signal) =>
      checkoutOf(fields.threadId, fields.projectId) === null
        ? null
        : workspaceFiles.readRevision(environmentId, fields, signal),
    attachSuffix: { context: gt`Context`, excerpt: gt`Excerpt` },
    ...(attach
      ? {
          attach: (file) =>
            attachWorkspaceContext({
              environmentId,
              threadId,
              maxBytes: attach.maxBytes,
              file,
            }),
          attachImage: (image) =>
            attachWorkspaceImage({
              environmentId,
              threadId,
              name: image.name,
              bytes: image.bytes,
            }),
        }
      : {}),
    readActivity: readWorkspaceActivity,
    ...(release ? { frames: workspaceFrames(environmentId, release) } : {}),
  });
  return { activity, attach, bridge, canRead, canReadFiles, services };
}

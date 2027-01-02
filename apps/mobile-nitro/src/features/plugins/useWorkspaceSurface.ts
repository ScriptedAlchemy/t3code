import { useAtomValue } from "@effect/atom-react";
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
import { type EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { addPastedTextAttachment } from "../../state/composerAttachments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { useFeatureBridge } from "./useFeatureBridge.ts";
import {
  attachWorkspaceImage,
  readWorkspaceActivity,
  verifiedRevisions,
  workspaceActivityAtom,
  workspaceFiles,
  workspaceFrames,
} from "./workspacePanels.ts";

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
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, projectId, threadId, release } = input;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const labels = {
    agent: m(msg("Agent")),
    fileChange: m(msg("File change")),
    fileSearch: m(msg("File search")),
    webSearch: m(msg("Web search")),
    command: m(msg("Command")),
    tool: m(msg("Tool")),
    checkpoint: m(msg("Checkpoint")),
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

  const threadShell = (sourceThreadId: string) =>
    appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({
        environmentId,
        threadId: ThreadId.make(sourceThreadId),
      }),
    );
  const open = (destination: WorkspaceResourceDestination) => {
    switch (destination.kind) {
      case "thread": {
        const thread = threadShell(destination.threadId);
        navigation.push("Thread", {
          environmentId,
          threadId: ThreadId.make(destination.threadId),
          title: thread?.title ?? "",
          subtitle: "",
        });
        return true;
      }
      case "pull-request":
        navigation.push("PullRequest", {
          environmentId,
          projectId: ProjectId.make(destination.projectId),
          repository: destination.repository,
          number: destination.number,
          title: `${destination.repository}#${destination.number}`,
          ...(destination.host === undefined ? {} : { host: destination.host }),
        });
        return true;
      case "url":
        openUrl(destination.url);
        return true;
      case "file":
        navigation.push("ThreadFile", {
          environmentId,
          threadId: ThreadId.make(destination.threadId),
          path: destination.path,
          ...(destination.line === undefined ? {} : { line: destination.line }),
        });
        return true;
      case "revision":
        navigation.push("PluginWorkspaceRevision", {
          revisionId: verifiedRevisions.put(destination.revision),
        });
        return true;
    }
  };
  /** The checkout a thread of a project works in: its worktree, else that project's root. */
  const checkoutOf = (sourceThreadId: string, inProject = projectId) => {
    const thread = threadShell(sourceThreadId);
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
    attachSuffix: { context: m(msg("Context")), excerpt: m(msg("Excerpt")) },
    ...(attach
      ? {
          // The thread composer's draft key, as Composer.tsx keys it.
          attach: (file) =>
            addPastedTextAttachment({
              key: `${environmentId}:${threadId}`,
              environmentId,
              text: file.body,
              name: file.name,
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

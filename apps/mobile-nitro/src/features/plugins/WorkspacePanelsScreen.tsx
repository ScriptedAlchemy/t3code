import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { useAtomValue } from "@effect/atom-react";
import {
  admittedWorkspacePanels,
  workspacePanelMount,
  type WorkspaceResourceDestination,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import {
  visibleWorkspacePanels,
  workspacePanelProjectKey,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanels";
import { workspaceActivityKey } from "@t3tools/client-runtime/state/workspace-activity";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { addPastedTextAttachment } from "../../state/composerAttachments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { PluginRuntimeView } from "./PluginRuntimeView.tsx";
import { useFeatureBridge } from "./useFeatureBridge.ts";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";
import {
  attachWorkspaceImage,
  verifiedRevisions,
  useWorkspacePanelMedia,
  readWorkspaceActivity,
  workspaceFrames,
  workspaceActivityAtom,
  workspaceFiles,
  workspacePanelStore,
} from "./workspacePanels.ts";

/**
 * apps/mobile's WorkspacePanelsScreen: a project's plugin workspace panels, each the plugin's web
 * panel in the server's runtime, switched, closed and reopened per project.
 */
export function WorkspacePanelsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PluginWorkspacePanels"];
  const { environmentId, projectId } = params;
  const threadId = params.threadId ?? "";
  const scope = { environmentId, projectId, threadId };
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const selection = usePluginRuntimeSelection(environmentId);
  const panels = admittedWorkspacePanels(config, environmentId, selection.contributions);
  const key = workspacePanelProjectKey(environmentId, ProjectId.make(projectId));
  const saved = useSyncExternalStore(
    workspacePanelStore.subscribe,
    workspacePanelStore.getSnapshot,
  );
  const visible = visibleWorkspacePanels(saved, key, panels);
  const active = visible.active;
  const labels = {
    agent: m(msg("Agent")),
    fileChange: m(msg("File change")),
    fileSearch: m(msg("File search")),
    webSearch: m(msg("Web search")),
    command: m(msg("Command")),
    tool: m(msg("Tool")),
    checkpoint: m(msg("Checkpoint")),
  };
  const activity = useAtomValue(workspaceActivityAtom(workspaceActivityKey(scope, labels)));
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  // Context goes to the panel's thread composer, as web's panel adds it to its draft.
  const attach =
    threadId !== "" && canOperate && canRead && maxUploadBytes !== undefined
      ? { maxBytes: clampFileAttachmentUploadBytes(maxUploadBytes) }
      : null;
  // The panel reads only its own plugin's operations, in this project.
  const bridge = useFeatureBridge(
    { environmentId, projectId, threadId: threadId === "" ? null : threadId },
    active ? [{ pluginId: active.pluginId, releaseId: active.releaseId }] : [],
  );
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((count) => count + 1);
  // One page per panel, release, scope, grant and retry; activity reaches it as updates, so the
  // plugin's own state, such as a paused Follow, outlasts new work and reconnects.
  const identity = active
    ? JSON.stringify([
        active.id,
        active.releaseId,
        scope,
        canReadFiles,
        attach,
        canRead,
        bridge.context ?? null,
        attempt,
      ])
    : null;
  const [mounted, setMounted] = useState<{
    readonly identity: string | null;
    readonly mount: ReturnType<typeof workspacePanelMount>;
  }>({ identity: null, mount: null });
  if (mounted.identity !== identity)
    setMounted({
      identity,
      mount: active
        ? workspacePanelMount({
            contributionId: active.id,
            release: { pluginId: active.pluginId, releaseId: active.releaseId },
            activity: activity.snapshot,
            canReadFiles,
            attach,
            // Frames are relayed from this client's own streams; the page never opens one.
            screens: canRead,
            ...(bridge.context ? { feature: bridge.context } : {}),
          })
        : null,
    });
  const mount = mounted.identity === identity ? mounted.mount : null;
  const media = useWorkspacePanelMedia(identity);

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
  /** The checkout a source thread works in: its worktree, else its project's root. */
  const checkoutOf = (sourceThreadId: string) => {
    const thread = threadShell(sourceThreadId);
    if (thread === null || thread.projectId !== projectId) return null;
    const project = appAtomRegistry.get(
      environmentProjects.projectAtom({ environmentId, projectId: ProjectId.make(projectId) }),
    );
    return thread.worktreePath ?? project?.workspaceRoot ?? null;
  };

  const menuItems: MenuItem[] = [
    ...visible.tabs.map((tab) => ({
      id: `open:${tab.id}`,
      title: tab.title,
      icon: "sidebar.right",
      selected: tab.id === active?.id,
      onPress: () => workspacePanelStore.open(key, tab.id),
    })),
    ...panels
      .filter((panel) => !visible.tabs.includes(panel))
      .map((panel) => ({
        id: `add:${panel.id}`,
        title: panel.title,
        subtitle: m(msg("Add panel")),
        icon: "plus",
        onPress: () => workspacePanelStore.open(key, panel.id),
      })),
    ...(visible.canReopen
      ? [
          {
            id: "reopen",
            title: m(msg("Reopen closed panel")),
            icon: "arrow.uturn.backward",
            onPress: () => void workspacePanelStore.reopen(key, panels),
          },
        ]
      : []),
  ];

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: active?.title ?? m(msg("Workspace panels")) }}
        {...(menuItems.length > 0
          ? {
              menus: [
                { id: "panels", title: m(msg("Panels")), icon: "sidebar.right", items: menuItems },
              ],
            }
          : {})}
        {...(active
          ? {
              actions: {
                items: [
                  {
                    id: "close",
                    title: m(msg`Close ${{ panel: active.title }}`),
                    systemImage: "xmark",
                  },
                ],
                onSelect: (id: string) => {
                  if (id === "close") workspacePanelStore.close(key, active.id);
                },
              },
            }
          : {})}
      />
      {active && mount ? (
        <PluginRuntimeView
          key={identity}
          environmentId={environmentId}
          mount={mount}
          label={active.title}
          onRetry={retry}
          activity={activity.snapshot}
          handlers={{
            ...bridge.handlers,
            ...capabilityHandlers(mount, {
              workspace: {
                access: () => ({ sourceThreadIds: activity.sourceThreadIds, canReadFiles, attach }),
                open,
                isShown: () => navigation.isFocused(),
                media,
                readFile: async (resource, signal) => {
                  const cwd = checkoutOf(resource.threadId);
                  return cwd === null
                    ? null
                    : workspaceFiles.readFile(
                        { environmentId, cwd, relativePath: resource.path },
                        signal,
                      );
                },
                readSource: async (location, signal) => {
                  const cwd = checkoutOf(location.threadId);
                  return cwd === null
                    ? null
                    : workspaceFiles.readSource(
                        { environmentId, cwd, relativePath: location.path },
                        signal,
                      );
                },
                // The revision's thread must still work in this project, as web checks its checkout.
                readRevision: async (fields, signal) =>
                  checkoutOf(fields.threadId) === null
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
                frames: workspaceFrames(environmentId, {
                  pluginId: active.pluginId,
                  releaseId: active.releaseId,
                }),
              },
            }),
          }}
        />
      ) : (
        <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
          {active ? (
            <ListMessage
              key="failed"
              icon="exclamationmark.triangle"
              title={m(msg`Couldn't open ${{ panel: active.title }}`)}
              detail={m(
                msg(
                  "This version of T3 Code can't read the panel's details from this environment. Update T3 Code here and on the environment, then try again.",
                ),
              )}
              actionLabel={m(msg("Try again"))}
              onAction={retry}
            />
          ) : panels.length > 0 ? (
            <GroupedSection key="panels" separated>
              {panels.map((panel) => (
                <GroupedRow
                  key={panel.id}
                  title={panel.title}
                  chevron
                  onPress={() => workspacePanelStore.open(key, panel.id)}
                />
              ))}
            </GroupedSection>
          ) : (
            <ListMessage
              key="none"
              icon="sidebar.right"
              title={m(msg("No workspace panels here"))}
              detail={m(msg("None of the plugins this environment runs has a workspace panel."))}
            />
          )}
        </ScrollPage>
      )}
    </View>
  );
}

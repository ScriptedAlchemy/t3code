import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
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
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListSection } from "../../components/ui/ListSection";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { readThreadShell } from "../../state/entities";
import { environmentProjects } from "../../state/projects";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { PluginRuntimeView } from "./PluginRuntimeView";
import { useFeatureBridge } from "./useFeatureBridge";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions";
import {
  attachWorkspaceContext,
  attachWorkspaceImage,
  verifiedRevisions,
  useWorkspacePanelMedia,
  readWorkspaceActivity,
  workspaceFrames,
  workspaceActivityAtom,
  workspaceFiles,
  workspacePanelStore,
} from "./workspacePanels";

type Params = {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId?: string;
};

/**
 * A project's plugin workspace panels, as web shows them beside a thread. Each panel is the plugin's
 * web panel in the server's runtime; this screen switches, closes and reopens them per project and
 * pushes the project's activity to the one on screen.
 */
export function WorkspacePanelsScreen({ route }: StaticScreenProps<Params>) {
  const gt = useGT();
  const navigation = useNavigation();
  const overlap = useBarOverlap();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const { projectId } = route.params;
  const threadId = route.params.threadId ?? "";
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
    agent: gt`Agent`,
    fileChange: gt`File change`,
    fileSearch: gt`File search`,
    webSearch: gt`Web search`,
    command: gt`Command`,
    tool: gt`Tool`,
    checkpoint: gt`Checkpoint`,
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
  // The page mounts once per panel, release, scope, grant and retry. Activity reaches it as updates,
  // so a reconnect or new work never remounts it and the plugin's own state, such as a paused
  // Follow, stays.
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
  /** The checkout a source thread works in: its worktree, else its project's root. */
  const checkoutOf = (sourceThreadId: string) => {
    const thread = readThreadShell({
      environmentId,
      threadId: ThreadId.make(sourceThreadId),
    });
    if (thread === null || thread.projectId !== projectId) return null;
    const project = appAtomRegistry.get(
      environmentProjects.projectAtom({ environmentId, projectId: ProjectId.make(projectId) }),
    );
    return thread.worktreePath ?? project?.workspaceRoot ?? null;
  };

  const menuItems: AppBarMenuItem[] = [
    ...(visible.tabs.length > 0
      ? [
          {
            id: "open",
            title: gt`Open`,
            inline: true,
            items: visible.tabs.map((tab) => ({
              id: `open:${tab.id}`,
              title: tab.title,
              selected: tab.id === active?.id,
              onPress: () => workspacePanelStore.open(key, tab.id),
            })),
          },
        ]
      : []),
    ...(panels.some((panel) => !visible.tabs.includes(panel))
      ? [
          {
            id: "add",
            title: gt`Add panel`,
            inline: true,
            items: panels
              .filter((panel) => !visible.tabs.includes(panel))
              .map((panel) => ({
                id: `add:${panel.id}`,
                title: panel.title,
                onPress: () => workspacePanelStore.open(key, panel.id),
              })),
          },
        ]
      : []),
    ...(visible.canReopen
      ? [
          {
            id: "reopen",
            title: gt`Reopen closed panel`,
            icon: "arrow.uturn.backward",
            onPress: () => void workspacePanelStore.reopen(key, panels),
          },
        ]
      : []),
  ];

  const body = (() => {
    if (selection.status === "loading") return <AppActivityIndicator />;
    if (active && mount) {
      return (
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
                frames: workspaceFrames(environmentId, {
                  pluginId: active.pluginId,
                  releaseId: active.releaseId,
                }),
              },
            }),
          }}
        />
      );
    }
    if (active)
      return (
        <View className="flex-1 items-center justify-center px-6">
          <EmptyState
            title={gt`Couldn't open ${{ panel: active.title }}`}
            detail={gt`This version of T3 Code can't read the panel's details from this environment. Update T3 Code here and on the environment, then try again.`}
            actionLabel={gt`Try again`}
            onAction={retry}
            variant="plain"
          />
        </View>
      );
    if (panels.length === 0)
      return (
        <EmptyState
          title={gt`No workspace panels here`}
          detail={gt`None of the plugins this environment runs has a workspace panel.`}
          variant="plain"
        />
      );
    return (
      <ScrollView contentContainerStyle={{ padding: 16 }}>
        <ListSection separated>
          {panels.map((panel) => (
            <NavigationRow
              key={panel.id}
              title={panel.title}
              onPress={() => workspacePanelStore.open(key, panel.id)}
            />
          ))}
        </ListSection>
      </ScrollView>
    );
  })();

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={active?.title ?? gt`Workspace panels`}
        onBack={() => navigation.goBack()}
        {...(menuItems.length > 0
          ? { menus: [{ title: gt`Panels`, icon: "sidebar.right", items: menuItems }] }
          : {})}
        {...(active
          ? {
              actions: [
                {
                  accessibilityLabel: gt`Close ${active.title}`,
                  icon: "xmark",
                  onPress: () => workspacePanelStore.close(key, active.id),
                },
              ],
            }
          : {})}
      />
      {/* A mounted panel's page keeps itself clear of the bar. */}
      <View className="flex-1" style={{ marginTop: active && mount ? 0 : overlap }}>
        {body}
      </View>
    </View>
  );
}

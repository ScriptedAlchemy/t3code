import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  admittedWorkspacePanels,
  workspacePanelMount,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import {
  visibleWorkspacePanels,
  workspacePanelProjectKey,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanels";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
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
import { serverEnvironment } from "../../state/server";
import { PluginRuntimeView } from "./PluginRuntimeView";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions";
import { useWorkspaceSurface } from "./useWorkspaceSurface";
import { useWorkspacePanelMedia, workspacePanelStore } from "./workspacePanels";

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
  const surface = useWorkspaceSurface({
    environmentId,
    projectId,
    threadId,
    release: active ? { pluginId: active.pluginId, releaseId: active.releaseId } : null,
  });
  const { activity, attach, bridge, canRead, canReadFiles } = surface;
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
              workspace: surface.services(media),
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

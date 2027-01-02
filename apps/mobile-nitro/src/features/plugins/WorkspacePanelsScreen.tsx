import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { useAtomValue } from "@effect/atom-react";
import {
  admittedWorkspacePanels,
  workspacePanelMount,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import {
  visibleWorkspacePanels,
  workspacePanelProjectKey,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanels";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { PluginRuntimeView } from "./PluginRuntimeView.tsx";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";
import { useWorkspaceSurface } from "./useWorkspaceSurface.ts";
import { useWorkspacePanelMedia, workspacePanelStore } from "./workspacePanels.ts";

/**
 * apps/mobile's WorkspacePanelsScreen: a project's plugin workspace panels, each the plugin's web
 * panel in the server's runtime, switched, closed and reopened per project.
 */
export function WorkspacePanelsScreen() {
  const m = useMessages();
  const theme = useTheme();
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
  const surface = useWorkspaceSurface({
    environmentId,
    projectId,
    threadId,
    release: active ? { pluginId: active.pluginId, releaseId: active.releaseId } : null,
  });
  const { activity, attach, bridge, canRead, canReadFiles } = surface;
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
              workspace: surface.services(media),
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

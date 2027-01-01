import { useAtomValue } from "@effect/atom-react";
import { admittedWorkspacePanels } from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import { workspacePanelProjectKey } from "@t3tools/client-runtime/pluginRuntime/workspacePanels";
import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes.ts";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";
import { workspacePanelStore } from "./workspacePanels.ts";

/**
 * Opens this project's plugin workspace panels, when a plugin this environment runs has one.
 * `panelOf` opens one plugin's own panel, for a menu that names the plugin.
 */
export function useWorkspacePanelsAction(
  environmentId: EnvironmentId,
  projectId: string | null,
  threadId: string | undefined,
): {
  readonly menuItem: MenuItem | null;
  readonly panelOf: (pluginId: string) => (() => void) | undefined;
} {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const panels =
    projectId === null ? [] : admittedWorkspacePanels(config, environmentId, contributions);
  if (projectId === null || panels.length === 0)
    return { menuItem: null, panelOf: () => undefined };
  const open = () =>
    navigation.push(PLUGIN_RUNTIME_ROUTES["workspace.panel"], {
      environmentId,
      projectId,
      ...(threadId !== undefined && { threadId }),
    });
  return {
    menuItem: {
      id: "plugin-workspace-panels",
      title: m(msg("Workspace panels")),
      icon: "sidebar.right",
      onPress: open,
    },
    panelOf: (pluginId) => {
      const panel = panels.find((entry) => entry.pluginId === pluginId);
      if (!panel) return undefined;
      return () => {
        workspacePanelStore.open(
          workspacePanelProjectKey(environmentId, ProjectId.make(projectId)),
          panel.id,
        );
        open();
      };
    },
  };
}

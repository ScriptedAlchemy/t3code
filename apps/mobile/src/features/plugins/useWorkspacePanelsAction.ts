import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { admittedWorkspacePanels } from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import { workspacePanelProjectKey } from "@t3tools/client-runtime/pluginRuntime/workspacePanels";
import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { serverEnvironment } from "../../state/server";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions";
import { workspacePanelStore } from "./workspacePanels";

/**
 * Opens this project's plugin workspace panels, when a plugin this environment runs has one.
 * `panelOf` opens one plugin's own panel, for a menu that names the plugin.
 */
export function useWorkspacePanelsAction(
  environmentId: EnvironmentId,
  projectId: string,
  threadId: string | undefined,
): {
  readonly menuItem: AppBarMenuItem | null;
  readonly panelOf: (pluginId: string) => (() => void) | undefined;
} {
  const gt = useGT();
  const navigation = useNavigation();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const panels = admittedWorkspacePanels(config, environmentId, contributions);
  const open = () =>
    navigation.navigate(PLUGIN_RUNTIME_ROUTES["workspace.panel"], {
      environmentId,
      projectId,
      ...(threadId !== undefined && { threadId }),
    });
  return {
    menuItem:
      panels.length === 0
        ? null
        : {
            id: "plugin-workspace-panels",
            title: gt`Workspace panels`,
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

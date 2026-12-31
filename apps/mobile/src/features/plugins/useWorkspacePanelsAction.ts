import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { admittedWorkspacePanels } from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { serverEnvironment } from "../../state/server";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions";

/** Opens this project's plugin workspace panels, when a plugin this environment runs has one. */
export function useWorkspacePanelsAction(
  environmentId: EnvironmentId,
  projectId: string,
  threadId: string | undefined,
): AppBarMenuItem | null {
  const gt = useGT();
  const navigation = useNavigation();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  if (admittedWorkspacePanels(config, environmentId, contributions).length === 0) return null;
  return {
    id: "plugin-workspace-panels",
    title: gt`Workspace panels`,
    icon: "sidebar.right",
    onPress: () =>
      navigation.navigate(PLUGIN_RUNTIME_ROUTES["workspace.panel"], {
        environmentId,
        projectId,
        ...(threadId !== undefined && { threadId }),
      }),
  };
}

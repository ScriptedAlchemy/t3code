import { useAtomValue } from "@effect/atom-react";
import { admittedWorkspacePanels } from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes.ts";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";

/** Opens this project's plugin workspace panels, when a plugin this environment runs has one. */
export function useWorkspacePanelsAction(
  environmentId: EnvironmentId,
  projectId: string | null,
  threadId: string | undefined,
): MenuItem | null {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  if (projectId === null) return null;
  if (admittedWorkspacePanels(config, environmentId, contributions).length === 0) return null;
  return {
    id: "plugin-workspace-panels",
    title: m(msg("Workspace panels")),
    icon: "sidebar.right",
    onPress: () =>
      navigation.push(PLUGIN_RUNTIME_ROUTES["workspace.panel"], {
        environmentId,
        projectId,
        ...(threadId !== undefined && { threadId }),
      }),
  };
}

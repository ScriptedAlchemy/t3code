import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  pluginSearchAdmitted,
  pluginSearchProject,
} from "@t3tools/client-runtime/pluginRuntime/search";
import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { useProject } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions";

/** Opens the plugins' search in this project or thread, when a plugin this environment runs has one. */
export function usePluginSearchAction(
  environmentId: EnvironmentId,
  projectId: string,
  threadId: string | undefined,
): AppBarMenuItem | null {
  const gt = useGT();
  const navigation = useNavigation();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const project = useProject({ environmentId, projectId: ProjectId.make(projectId) });
  if (!pluginSearchProject(project)) return null;
  const scope = { environmentId, projectId, ...(threadId !== undefined && { threadId }) };
  if (pluginSearchAdmitted(config, environmentId, contributions).length === 0) return null;
  return {
    id: "plugin-search",
    title: gt`Search plugins`,
    icon: "magnifyingglass",
    onPress: () => navigation.navigate(PLUGIN_RUNTIME_ROUTES["search.source"], scope),
  };
}

import { useAtomValue } from "@effect/atom-react";
import {
  pluginSearchAdmitted,
  pluginSearchProject,
} from "@t3tools/client-runtime/pluginRuntime/search";
import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { projectAtomOrNone } from "../../state/threads.ts";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes.ts";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";

/** Opens the plugins' search in this project or thread, when a plugin this environment runs has one. */
export function usePluginSearchAction(
  environmentId: EnvironmentId,
  projectId: string | null,
  threadId: string | undefined,
): MenuItem | null {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const project = useAtomValue(
    projectAtomOrNone(environmentId, projectId === null ? null : ProjectId.make(projectId)),
  );
  if (projectId === null || !pluginSearchProject(project)) return null;
  const scope = { environmentId, projectId, ...(threadId !== undefined && { threadId }) };
  if (pluginSearchAdmitted(config, environmentId, contributions).length === 0) return null;
  return {
    id: "plugin-search",
    title: m(msg("Search plugins")),
    icon: "magnifyingglass",
    onPress: () => navigation.push(PLUGIN_RUNTIME_ROUTES["search.source"], scope),
  };
}

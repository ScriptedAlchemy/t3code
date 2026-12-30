import { StackActions } from "@react-navigation/native";
import {
  pluginThreadMenuEntries,
  pluginScreenProjectId,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { use } from "react";
import { Keyboard } from "react-native";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { useProject } from "../../state/entities";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";

export function useThreadPluginActions(
  config: ServerConfig | null | undefined,
  placement: "thread-actions" | "composer-actions",
  scope: ScopedProjectRef | null,
) {
  const closeInspectorSheet = use(InspectorSheetContext);
  const project = useProject(scope);
  if (!scope) return [];
  return pluginThreadMenuEntries(config, placement, {
    environmentId: scope.environmentId,
    projectId: pluginScreenProjectId(project, config),
  }).map(({ id, title, target }) => ({
    id,
    title,
    icon: "puzzlepiece.extension",
    onPress: () => {
      Keyboard.dismiss();
      const open = () =>
        rootNavigationRef.dispatch(StackActions.push("SettingsPluginScreen", target));
      if (closeInspectorSheet) closeInspectorSheet(open);
      else open();
    },
  }));
}

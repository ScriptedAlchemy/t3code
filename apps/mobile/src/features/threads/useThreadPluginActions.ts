import {
  pluginThreadMenuEntries,
  pluginScreenProjectId,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { use } from "react";
import { Keyboard } from "react-native";

import { useProject } from "../../state/entities";
import { openPluginScreen } from "../settings/openPluginScreen";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";

/**
 * `panelOf` opens a plugin beside this thread where its sidebar screen would leave the thread. A
 * screen with a live view takes the thread along, so it opens itself.
 */
export function useThreadPluginActions(
  config: ServerConfig | null | undefined,
  placement: "thread-actions" | "composer-actions",
  scope: (ScopedProjectRef & { readonly threadId?: ThreadId | undefined }) | null,
  panelOf?: (pluginId: string) => (() => void) | undefined,
) {
  const closeInspectorSheet = use(InspectorSheetContext);
  const project = useProject(scope);
  if (!scope) return [];
  return pluginThreadMenuEntries(config, placement, {
    environmentId: scope.environmentId,
    projectId: pluginScreenProjectId(project, config),
    threadId: scope.threadId,
  }).map(({ id, title, target, view }) => ({
    id,
    title,
    icon: "puzzlepiece.extension",
    onPress: () => {
      Keyboard.dismiss();
      const open =
        (target.placement === "sidebar" && !view && panelOf?.(target.pluginId)) ||
        (() => openPluginScreen(target, view));
      if (closeInspectorSheet) closeInspectorSheet(open);
      else open();
    },
  }));
}

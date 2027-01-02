import { useAtomValue } from "@effect/atom-react";
import {
  pluginThreadMenuEntries,
  pluginScreenProjectId,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useMemo } from "react";

import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { openPluginScreen } from "../settings/openPluginScreen.ts";
import { PLUGIN_ICON } from "../settings/PluginIcon.tsx";

const noEnvironment = Atom.make(null);

/**
 * `panelOf` opens a plugin beside this thread where its sidebar screen would leave the thread. A
 * screen with a live view takes the thread along, so it opens itself.
 */
export function useThreadPluginActions(
  placement: "thread-actions" | "composer-actions",
  environmentId: EnvironmentId | null,
  project: EnvironmentProject | null,
  threadId?: ThreadId,
  panelOf?: (pluginId: string) => (() => void) | undefined,
): ReadonlyArray<MenuItem> {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const config = useAtomValue(
    environmentId ? environmentPresentations.presentationAtom(environmentId) : noEnvironment,
    (owner) =>
      owner?.entry.enabled && owner.connection.phase === "connected" ? owner.serverConfig : null,
  );
  const projectId = pluginScreenProjectId(project, config);
  return useMemo(
    () =>
      environmentId === null
        ? []
        : pluginThreadMenuEntries(config, placement, { environmentId, projectId, threadId }).map(
            ({ id, title, target, view }) => ({
              id,
              title,
              icon: PLUGIN_ICON,
              onPress:
                (target.placement === "sidebar" && !view && panelOf?.(target.pluginId)) ||
                (() => openPluginScreen(navigation, target, view)),
            }),
          ),
    [config, environmentId, navigation, panelOf, placement, projectId, threadId],
  );
}

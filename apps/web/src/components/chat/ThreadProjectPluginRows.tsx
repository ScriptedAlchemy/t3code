import { useRouter } from "@tanstack/react-router";
import {
  pluginProjectShortcuts,
  pluginScreenProjectId,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ChevronRightIcon, PuzzleIcon } from "lucide-react";

import { useUiCompositionValue } from "~/federation/uiComposition";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { pluginPageLink } from "../plugins/pluginPageNavigation";
import { openPluginScreen } from "../plugins/pluginScreenNavigation";
import { workspaceRuntimeRequestGeneration } from "../plugins/workspaceRuntimeRequests";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

export function ThreadProjectPluginRows({ project }: { readonly project: EnvironmentProject }) {
  const { environmentId } = project;
  const router = useRouter();
  const inMainWindow = useOwnerWindow() === window;
  const pages = useUiCompositionValue((snapshot) => snapshot.pages);
  const environment = useEnvironment(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const config = environment?.connection.phase === "connected" ? environment.serverConfig : null;
  const projectId = pluginScreenProjectId(project, config);
  if (!config || !canRead || !projectId) return null;

  const scope = { environmentId, projectId };
  const shortcuts = pluginProjectShortcuts(config, scope).map(({ id, title, target }) => ({
    id,
    title,
    open: () => openPluginScreen(target, router),
  }));
  // Older releases can supply a page alone. A matching screen owns its placements and fallback.
  if (inMainWindow) {
    for (const page of pages) {
      if (workspaceRuntimeRequestGeneration(config, scope, page) === null) continue;
      const plugin = config.featurePlugins?.find((entry) => entry.pluginId === page.pluginId);
      if (plugin?.screens?.some((screen) => page.id === `${page.pluginId}/${screen.localId}`))
        continue;
      shortcuts.push({
        id: page.id,
        title: page.title,
        open: () => void router.navigate(pluginPageLink(page, scope)),
      });
    }
  }
  return shortcuts.map(({ id, title, open }) => (
    <ThreadDetailsControl key={id} onClick={open} title={title}>
      <PuzzleIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span dir="auto" className="min-w-0 flex-1 truncate">
        {title}
      </span>
      <ChevronRightIcon aria-hidden className="size-3 text-muted-foreground" />
    </ThreadDetailsControl>
  ));
}

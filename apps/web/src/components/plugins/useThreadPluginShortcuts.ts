import { useRouter } from "@tanstack/react-router";
import {
  pluginProjectShortcuts,
  pluginScreenProjectId,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import { useUiCompositionValue } from "~/federation/uiComposition";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { pluginPageLink } from "./pluginPageNavigation";
import { openPluginScreen } from "./pluginScreenNavigation";
import { useWorkspacePanelActions } from "./useFollowWorkspacePanel";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

interface Release {
  readonly pluginId: string;
  readonly releaseId: string;
}

const NONE: ReadonlyArray<never> = [];

/**
 * Where a thread's plugins open. One with a workspace panel opens beside the chat; only one
 * without a panel leaves the thread for its page.
 */
export function useThreadPluginShortcuts(
  project: EnvironmentProject,
  threadId: ThreadId,
): ReadonlyArray<{ readonly id: string; readonly title: string; readonly open: () => void }> {
  const { environmentId } = project;
  const router = useRouter();
  const inMainWindow = useOwnerWindow() === window;
  const pages = useUiCompositionValue((snapshot) => snapshot.pages);
  const panels = useWorkspacePanelActions({ environmentId, threadId });
  const environment = useEnvironment(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const config = environment?.connection.phase === "connected" ? environment.serverConfig : null;
  const projectId = pluginScreenProjectId(project, config);
  if (!config || !canRead || !projectId) return NONE;

  const scope = { environmentId, projectId };
  const runs = (release: Release) =>
    workspaceRuntimeRequestGeneration(config, scope, release) !== null;
  const livePanels = panels.filter(runs);
  const beside = ({ pluginId }: Release, leave: () => void) => {
    const panel = livePanels.find((entry) => entry.pluginId === pluginId);
    return () => {
      if (!panel?.onOpen()) leave();
    };
  };
  const shortcuts = pluginProjectShortcuts(config, scope).map(({ id, title, target }) => ({
    id,
    title,
    open: beside(target, () => openPluginScreen(target, router)),
  }));
  // Older releases can supply a page alone. A matching screen owns its placements and fallback.
  if (inMainWindow) {
    for (const page of pages) {
      if (!runs(page)) continue;
      const plugin = config.featurePlugins?.find((entry) => entry.pluginId === page.pluginId);
      if (plugin?.screens?.some((screen) => page.id === `${page.pluginId}/${screen.localId}`))
        continue;
      shortcuts.push({
        id: page.id,
        title: page.title,
        open: beside(page, () => void router.navigate(pluginPageLink(page, scope))),
      });
    }
  }
  return shortcuts;
}

import {
  pluginScreenForTarget,
  type PluginScreenTarget,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import * as Atom from "effect/reactivity/Atom";

import { getUiComposition } from "~/federation/uiComposition";
import type { AppRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readEnvironment } from "~/state/environments";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import { pluginPageLink } from "./pluginPageNavigation";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

export const pluginScreenTargetAtom = Atom.make<PluginScreenTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("plugins:screen"),
);

export function openPluginScreen(target: PluginScreenTarget, router?: AppRouter): void {
  // A pop-out shares the main router. Keep its screen in that window instead of moving the main one.
  if (router && useThreadPopoutStore.getState().workingKey === null) {
    const { environmentId, projectId, pluginId, screenId } = target;
    const environment = readEnvironment(environmentId);
    const config = environment?.connection.phase === "connected" ? environment.serverConfig : null;
    const page = getUiComposition()
      .getSnapshot()
      .pages.find((page) => page.pluginId === pluginId && page.id === `${pluginId}/${screenId}`);
    if (
      page &&
      pluginScreenForTarget(config, target) &&
      workspaceRuntimeRequestGeneration(config, target, page) === target.generation
    ) {
      void router.navigate(
        pluginPageLink(page, { environmentId, ...(projectId && { projectId }) }),
      );
      return;
    }
  }
  appAtomRegistry.set(pluginScreenTargetAtom, target);
}

export function closePluginScreen(): void {
  appAtomRegistry.set(pluginScreenTargetAtom, null);
}

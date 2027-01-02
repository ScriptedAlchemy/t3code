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
import { openScreenView } from "./screenViewNavigation";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

export const pluginScreenTargetAtom = Atom.make<PluginScreenTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("plugins:screen"),
);

/** Every menu's way to a screen: its live view, its page, or the list the host draws from it. */
export function openPluginScreen(target: PluginScreenTarget, router: AppRouter): void {
  const { environmentId, projectId, pluginId, screenId } = target;
  const environment = readEnvironment(environmentId);
  const config = environment?.connection.phase === "connected" ? environment.serverConfig : null;
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  const surfaces = getUiComposition().getSnapshot();
  const running = <Surface extends { id: string; pluginId: string; releaseId: string }>(
    candidates: ReadonlyArray<Surface>,
  ) =>
    candidates.find(
      (entry) =>
        entry.id === `${pluginId}/${screenId}` &&
        pluginScreenForTarget(config, target)?.source.generation ===
          workspaceRuntimeRequestGeneration(config, target, entry),
    );
  const view = running(surfaces.screenViews);
  if (view && projectId) {
    const popout = popouts.find((entry) => entry.key === workingKey);
    openScreenView(popout?.window ?? window, router, view.id, { environmentId, projectId });
    return;
  }
  // A pop-out shares the main router. Keep its screen in that window instead of moving the main one.
  const page = workingKey === null ? running(surfaces.pages) : undefined;
  if (page) {
    void router.navigate(pluginPageLink(page, { environmentId, ...(projectId && { projectId }) }));
    return;
  }
  appAtomRegistry.set(pluginScreenTargetAtom, target);
}

export function closePluginScreen(): void {
  appAtomRegistry.set(pluginScreenTargetAtom, null);
}

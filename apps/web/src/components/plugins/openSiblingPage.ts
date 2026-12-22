import type { RegisteredPluginPage, RegisteredSettingsPage } from "@t3tools/plugin-api/ui-registry";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";

import { getUiComposition } from "../../federation/uiComposition";
import { getClientSettings } from "../../hooks/useSettings";
import { readProjects, readThreadShell } from "../../state/entities";
import { readPrimaryEnvironmentId } from "../../state/environments";
import type { PluginSettingsWorld } from "./pluginPageSettings";

export function readPluginSettingsWorld(): PluginSettingsWorld {
  return {
    projects: readProjects(),
    thread: readThreadShell,
    grouping: selectProjectGroupingSettings(getClientSettings()),
    primaryEnvironmentId: readPrimaryEnvironmentId(),
  };
}

type Sibling =
  | { readonly kind: "pages"; readonly entry: RegisteredPluginPage }
  | { readonly kind: "settingsPages"; readonly entry: RegisteredSettingsPage };

interface SiblingRoute {
  /** The location the navigation must land on. */
  readonly destination: string;
  readonly go: () => Promise<unknown>;
}

/**
 * Opens another page of the caller's own active release instance, whether it is a navigation or a
 * settings page. Every check runs before the move and again after it settles, so an unloaded,
 * replaced or superseded caller or destination never reports success.
 */
export async function openSiblingPage(input: {
  readonly registry: ReturnType<typeof getUiComposition>;
  readonly source: Sibling;
  readonly qualifiedPageId: string;
  /** False once the caller's view is gone or the location it was opened at has changed. */
  readonly isOpen: () => boolean;
  readonly currentHref: () => string;
  /** Null refuses the page, for a scope the host cannot vouch for. */
  readonly route: (target: Sibling) => SiblingRoute | null;
}): Promise<boolean> {
  const { registry, source, qualifiedPageId } = input;
  const live = (sibling: Sibling) => {
    const active: ReadonlyArray<{ readonly id: string; readonly instanceId: number }> =
      registry.getSnapshot()[sibling.kind];
    return (
      getUiComposition() === registry &&
      active.some(
        (entry) => entry.id === sibling.entry.id && entry.instanceId === sibling.entry.instanceId,
      )
    );
  };
  if (!input.isOpen() || !live(source)) return false;
  const same = (entry: Sibling["entry"]) =>
    entry.id === qualifiedPageId &&
    entry.pluginId === source.entry.pluginId &&
    entry.releaseId === source.entry.releaseId &&
    entry.instanceId === source.entry.instanceId;
  const snapshot = registry.getSnapshot();
  const settings = snapshot.settingsPages.find(same);
  const navigation = snapshot.pages.find(same);
  const target: Sibling | null = settings
    ? { kind: "settingsPages", entry: settings }
    : navigation
      ? { kind: "pages", entry: navigation }
      : null;
  const route = target && input.route(target);
  if (!target || !route) return false;
  return route.go().then(
    () => input.currentHref() === route.destination && live(target),
    () => false,
  );
}

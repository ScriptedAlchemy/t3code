import {
  decodeFeaturePluginSelection,
  isHostedFeatureRelease,
  type InstalledFeatureSelection,
} from "./featureRelease.ts";
import { compileBrowserOriginPolicy, type BrowserOriginPolicy } from "./uiMetadata.ts";

/**
 * Deny-only origin rules of the features this host process selected. Each preview engine
 * enforces its own host's selection; a connecting client's distribution never configures it.
 * A configured `T3CODE_FEATURE_PLUGINS` replaces the installed selection, as in the feature runtime.
 */
export function browserHostOriginPolicy(
  configured: string | undefined,
  installed:
    | {
        readonly selection: Pick<InstalledFeatureSelection, "plugins">;
        readonly unavailable: ReadonlyArray<{ readonly pluginId: string }>;
      }
    | undefined,
) {
  const json = configured?.trim();
  // A selected release whose artifacts fail verification is disabled, but its rules still apply.
  const unavailable = new Set(installed?.unavailable.map(({ pluginId }) => pluginId));
  const plugins = json
    ? decodeFeaturePluginSelection(JSON.parse(json)).plugins
    : installed?.selection.plugins.map((plugin) =>
        unavailable.has(plugin.release.pluginId) ? { ...plugin, enabled: true } : plugin,
      );
  return compileBrowserOriginPolicy(
    (plugins ?? []).filter(
      ({ release }) => !("operations" in release) || isHostedFeatureRelease(release),
    ),
  );
}

export const inactiveBrowserOriginPolicy = compileBrowserOriginPolicy([]);

/**
 * Used when a host has a feature selection whose rules it cannot read: every navigation that
 * could reach an origin is refused rather than letting the rules silently lapse.
 */
export const unavailableBrowserOriginPolicy: BrowserOriginPolicy = Object.freeze({
  active: true,
  unavailable: true,
  origins: [],
  denies: (url: string | null | undefined) => !!url && !url.startsWith("about:"),
});

export const blockedNavigationMessage = (policy: BrowserOriginPolicy) =>
  policy.unavailable
    ? "Previews are blocked: this host's feature selection could not be read, so its browser origin rules cannot be enforced. Run t3 plugins feature status."
    : "A browser extension blocked this address.";

export { compileBrowserOriginPolicy } from "./uiMetadata.ts";
export type { BrowserOriginPolicy } from "./uiMetadata.ts";

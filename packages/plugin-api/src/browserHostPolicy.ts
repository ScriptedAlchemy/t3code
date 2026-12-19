import {
  decodeFeaturePluginSelection,
  isHostedFeatureRelease,
  type InstalledFeatureSelection,
} from "./featureRelease.ts";
import { compileBrowserOriginPolicy } from "./uiMetadata.ts";

/**
 * Deny-only origin rules of the features this host process selected. Each preview engine
 * enforces its own host's selection; a connecting client's distribution never configures it.
 * A configured `T3CODE_FEATURE_PLUGINS` replaces the installed selection, as in the feature runtime.
 */
export function browserHostOriginPolicy(
  configured: string | undefined,
  installed: Pick<InstalledFeatureSelection, "plugins"> | undefined,
) {
  const json = configured?.trim();
  const plugins = json
    ? decodeFeaturePluginSelection(JSON.parse(json)).plugins
    : installed?.plugins;
  return compileBrowserOriginPolicy(
    (plugins ?? []).filter(
      ({ release }) => !("operations" in release) || isHostedFeatureRelease(release),
    ),
  );
}

export const inactiveBrowserOriginPolicy = compileBrowserOriginPolicy([]);
export type { BrowserOriginPolicy } from "./uiMetadata.ts";

import {
  decodeFeaturePluginSelection,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { decodeUiPluginSelection } from "@t3tools/plugin-api/ui-release";

import { initializeFederatedUiPlugins } from "./uiPlugins";

/** Feature releases contribute to the same registry and ordering as UI-only releases. */
export function combineUiPluginSelections(uiInput: unknown, featureInput: unknown) {
  const ui = decodeUiPluginSelection(
    uiInput === undefined || uiInput === ""
      ? { format: 1, plugins: [] }
      : typeof uiInput === "string"
        ? JSON.parse(uiInput)
        : uiInput,
  );
  const features = decodeFeaturePluginSelection(
    typeof featureInput === "string" ? JSON.parse(featureInput) : featureInput,
  );
  const uiPluginIds = new Set(ui.plugins.map(({ release }) => release.pluginId));
  for (const { release } of features.plugins) {
    if (uiPluginIds.has(release.pluginId)) {
      throw new Error(`Plugin '${release.pluginId}' is selected as both a UI and feature release.`);
    }
  }
  return decodeUiPluginSelection({
    ...ui,
    plugins: [
      ...ui.plugins,
      ...features.plugins
        .filter(({ release }) => release.contributions.length > 0)
        .map(({ enabled, release }) => ({
          enabled,
          release: toFeatureUiRelease(release),
        })),
    ],
  });
}

export function initializeFederatedFeaturePlugins(
  uiInput: unknown,
  featureInput: unknown,
  loadRemote?: Parameters<typeof initializeFederatedUiPlugins>[1],
) {
  const features = decodeFeaturePluginSelection(
    typeof featureInput === "string" ? JSON.parse(featureInput) : featureInput,
  );
  return initializeFederatedUiPlugins(
    combineUiPluginSelections(uiInput, features),
    loadRemote,
    (release) => {
      const feature = features.plugins.find((entry) => entry.release.pluginId === release.pluginId);
      if (feature !== undefined)
        validateFeatureReleaseCompatibility(feature.release, featureHostCompatibility);
    },
  );
}

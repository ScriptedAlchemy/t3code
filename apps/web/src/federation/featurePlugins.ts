import {
  decodeFeaturePluginSelection,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { decodeUiPluginSelection } from "@t3tools/plugin-api/ui-release";

import { initializeFederatedUiPlugins } from "./uiPlugins";

const parse = (input: unknown) => (typeof input === "string" ? JSON.parse(input) : input);

export function initializeFederatedFeaturePlugins(
  uiInput: unknown,
  featureInput: unknown,
  loadRemote?: Parameters<typeof initializeFederatedUiPlugins>[1],
) {
  const features = decodeFeaturePluginSelection(parse(featureInput));
  const uiInputValue =
    uiInput === undefined || uiInput === "" ? { format: 1, plugins: [] } : parse(uiInput);
  // A feature plugin may declare the selected replacement, so only the merged selection validates it.
  const selectedReplacement = (uiInputValue as { selectedReplacement?: unknown } | null)
    ?.selectedReplacement;
  const ui = decodeUiPluginSelection(
    typeof uiInputValue === "object" && uiInputValue !== null
      ? Object.fromEntries(
          Object.entries(uiInputValue).filter(([key]) => key !== "selectedReplacement"),
        )
      : uiInputValue,
  );
  const uiPluginIds = new Set(ui.plugins.map(({ release }) => release.pluginId));
  for (const { release } of features.plugins) {
    if (uiPluginIds.has(release.pluginId)) {
      throw new Error(`Plugin '${release.pluginId}' is selected as both a UI and feature release.`);
    }
  }
  const selection = decodeUiPluginSelection({
    ...ui,
    ...(selectedReplacement === undefined ? {} : { selectedReplacement }),
    plugins: [
      ...ui.plugins,
      ...features.plugins
        .filter(
          ({ release }) =>
            release.contributions.length > 0 ||
            release.providedServices?.some(({ token }) => token.target === "web") === true ||
            release.requiredServices?.some(({ token }) => token.target === "web") === true ||
            release.optionalServices?.some(({ token }) => token.target === "web") === true,
        )
        .map(({ enabled, release }) => ({
          enabled,
          release: toFeatureUiRelease(release),
        })),
    ],
  });
  return initializeFederatedUiPlugins(selection, loadRemote, (release) => {
    const feature = features.plugins.find((entry) => entry.release.pluginId === release.pluginId);
    if (feature !== undefined)
      validateFeatureReleaseCompatibility(feature.release, featureHostCompatibility);
    return feature?.release;
  });
}

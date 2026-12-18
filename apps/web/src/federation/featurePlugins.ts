import {
  decodeFeaturePluginSelection,
  isHostedFeatureRelease,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { decodeUiPluginSelection, UiPluginSelection } from "@t3tools/plugin-api/ui-release";
import * as Schema from "effect/Schema";

import { initializeFederatedUiPlugins } from "./uiPlugins";

const decodeUi = Schema.decodeUnknownSync(UiPluginSelection);
const parse = (input: unknown) => (typeof input === "string" ? JSON.parse(input) : input);

export function initializeFederatedFeaturePlugins(
  uiInput: unknown,
  featureInput: unknown,
  loadRemote?: Parameters<typeof initializeFederatedUiPlugins>[1],
) {
  const features = decodeFeaturePluginSelection(parse(featureInput));
  // A feature may own the replacement, so resolve it only after merging both selections.
  const ui = decodeUi(
    uiInput === undefined || uiInput === "" ? { format: 1, plugins: [] } : parse(uiInput),
  );
  const featureReleases = new Map(
    features.plugins.map(({ release }) => [release.pluginId, release]),
  );
  for (const { release } of ui.plugins) {
    if (featureReleases.has(release.pluginId)) {
      throw new Error(`UI plugin '${release.pluginId}' has more than one selected release.`);
    }
  }
  const selection = decodeUiPluginSelection({
    ...ui,
    plugins: [
      ...ui.plugins,
      ...features.plugins.flatMap(({ enabled, release }) =>
        isHostedFeatureRelease(release) ? [{ enabled, release: toFeatureUiRelease(release) }] : [],
      ),
    ],
  });
  return initializeFederatedUiPlugins(selection, loadRemote, (release) => {
    const feature = featureReleases.get(release.pluginId);
    if (feature !== undefined)
      validateFeatureReleaseCompatibility(feature, featureHostCompatibility);
  });
}

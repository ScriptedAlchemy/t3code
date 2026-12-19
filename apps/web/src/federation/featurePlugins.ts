import {
  BrowserFeatureSelection,
  projectBrowserFeatures,
} from "@t3tools/plugin-api/browser-selection";
import {
  decodeFeaturePluginSelection,
  validateFeatureHostCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { decodeUiPluginSelection, UiPluginSelection } from "@t3tools/plugin-api/ui-release";
import * as Schema from "effect/Schema";

import { isInstalledPluginEntry } from "./host";
import { initializeFederatedUiPlugins } from "./uiPlugins";

const decodeBrowser = Schema.decodeUnknownSync(BrowserFeatureSelection, {
  onExcessProperty: "error",
});
const decodeUi = Schema.decodeUnknownSync(UiPluginSelection);
const parse = (input: unknown) => (typeof input === "string" ? JSON.parse(input) : input);

export function initializeFederatedFeaturePlugins(
  uiInput: unknown,
  featureInput: unknown,
  loadRemote?: Parameters<typeof initializeFederatedUiPlugins>[1],
) {
  return loadFeatures(
    uiInput,
    projectBrowserFeatures(decodeFeaturePluginSelection(parse(featureInput))),
    loadRemote,
  );
}

export function initializeInstalledFeatures(
  uiInput: unknown,
  input: unknown,
  loadRemote?: Parameters<typeof initializeFederatedUiPlugins>[1],
) {
  const features = decodeBrowser(input);
  for (const { release } of features.plugins) {
    if (!isInstalledPluginEntry(release.artifacts.web.entry))
      throw new Error("Expected a verified feature browser artifact.");
  }
  return loadFeatures(uiInput, features, loadRemote);
}

function loadFeatures(
  uiInput: unknown,
  features: BrowserFeatureSelection,
  loadRemote?: Parameters<typeof initializeFederatedUiPlugins>[1],
) {
  // A feature may own the replacement, so resolve it only after merging both selections.
  const ui = decodeUi(
    uiInput === undefined || uiInput === "" ? { format: 1, plugins: [] } : parse(uiInput),
  );
  const selection = decodeUiPluginSelection({
    ...(features.selectedEditor === undefined ? {} : { selectedEditor: features.selectedEditor }),
    ...ui,
    plugins: [...ui.plugins, ...features.plugins],
  });
  return initializeFederatedUiPlugins(selection, loadRemote, (release) => {
    const feature = features.plugins.find((entry) => entry.release.pluginId === release.pluginId);
    if (feature) validateFeatureHostCompatibility(feature.release, featureHostCompatibility);
  });
}

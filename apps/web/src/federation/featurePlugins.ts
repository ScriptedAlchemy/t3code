import {
  BrowserFeatureSelection,
  projectBrowserFeatures,
} from "@t3tools/plugin-api/browser-selection";
import {
  decodeFeaturePluginSelection,
  validateFeatureHostCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { decodeBrowserUiPluginSelection, UiPluginSelection } from "@t3tools/plugin-api/ui-release";
import * as Schema from "effect/Schema";

import { isInstalledPluginEntry } from "./host";
import { composeUiPlugins, type RemoteLoader } from "./uiPlugins";
import { rememberLoadedFeatures } from "./unloadedFeatures";

const decodeBrowser = Schema.decodeUnknownSync(BrowserFeatureSelection, {
  onExcessProperty: "error",
});
const decodeUi = Schema.decodeUnknownSync(UiPluginSelection);
const parse = (input: unknown) => (typeof input === "string" ? JSON.parse(input) : input);

export function initializeFederatedFeaturePlugins(
  uiInput: unknown,
  featureInput: unknown,
  loadRemote?: RemoteLoader,
) {
  const selection = decodeFeaturePluginSelection(parse(featureInput));
  // The browser has no use for the distribution's thread policy default.
  const { plugins } = selection;
  return loadFeatures(uiInput, projectBrowserFeatures({ format: 1, plugins }), loadRemote, plugins);
}

export function initializeInstalledFeatures(
  uiInput: unknown,
  input: unknown,
  loadRemote?: RemoteLoader,
) {
  const features = decodeBrowser(input);
  for (const { release } of features.plugins) {
    if (!isInstalledPluginEntry(release.artifacts.web.entry))
      throw new Error("Expected a verified feature browser artifact.");
  }
  rememberLoadedFeatures(features);
  return loadFeatures(uiInput, features, loadRemote);
}

function loadFeatures(
  uiInput: unknown,
  features: BrowserFeatureSelection,
  loadRemote?: RemoteLoader,
  selected: ReadonlyArray<{ release: { pluginId: string } }> = features.plugins,
) {
  // A feature may own the replacement, so resolve it only after merging both selections.
  const ui = decodeUi(
    uiInput === undefined || uiInput === "" ? { format: 1, plugins: [] } : parse(uiInput),
  );
  const featureIds = new Set(selected.map(({ release }) => release.pluginId));
  for (const { release } of ui.plugins) {
    if (featureIds.has(release.pluginId)) {
      throw new Error(`UI plugin '${release.pluginId}' has more than one selected release.`);
    }
  }
  // UI-only releases were decoded with the narrow schema above; only projected features may carry
  // feature contribution kinds into the merged browser selection.
  const selection = decodeBrowserUiPluginSelection({
    ...(features.selectedEditor === undefined ? {} : { selectedEditor: features.selectedEditor }),
    ...(features.selectedReplacement === undefined
      ? {}
      : { selectedReplacement: features.selectedReplacement }),
    ...ui,
    plugins: [...ui.plugins, ...features.plugins],
  });
  return composeUiPlugins(selection, loadRemote, (release) => {
    const feature = features.plugins.find((entry) => entry.release.pluginId === release.pluginId);
    if (feature) validateFeatureHostCompatibility(feature.release, featureHostCompatibility);
  });
}

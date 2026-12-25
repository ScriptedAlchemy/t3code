import * as Schema from "effect/Schema";
import { type ActiveFeatureSelection, isHostedFeatureRelease } from "./featureRelease.ts";
import { projectFeatureUiRelease } from "./featureReleaseUi.ts";
import { BrowserUiPluginRelease, UiPluginSelection } from "./uiMetadata.ts";

import {
  BrowserProviderRelease,
  ProviderPluginSelection,
  ProviderPluginRelease,
  validateRemoteProviderUrl,
} from "./release.ts";

export const BrowserProviderSelection = Schema.Union([
  ProviderPluginSelection,
  Schema.Struct({
    format: Schema.Literal(2),
    plugins: Schema.Array(
      Schema.Struct({ enabled: Schema.Boolean, release: BrowserProviderRelease }),
    ),
  }),
]);
export type BrowserProviderSelection = typeof BrowserProviderSelection.Type;

export const decodeBrowserProviderSelection = Schema.decodeUnknownSync(BrowserProviderSelection, {
  onExcessProperty: "error",
});

export function remoteWebEntry(entry: string): string | undefined {
  if (entry.startsWith("/federation/installed/")) return undefined;
  if (validateRemoteProviderUrl(entry) !== entry) {
    throw new Error("Remote provider web entries must be normalized absolute URLs.");
  }
  return entry;
}

export function projectBrowserSelection(
  selection: ProviderPluginSelection,
): BrowserProviderSelection {
  if (!selection.plugins.some(({ release }) => remoteWebEntry(release.artifacts.web.entry))) {
    return selection;
  }
  return {
    format: 2,
    plugins: selection.plugins.map(({ enabled, release: { artifacts, ...release } }) => ({
      enabled,
      release: { ...release, artifacts: { web: artifacts.web } },
    })),
  };
}

export function remoteWebOrigins(selection: BrowserProviderSelection): ReadonlyArray<string> {
  const origins = new Set<string>();
  for (const { enabled, release } of selection.plugins) {
    const entry = enabled ? remoteWebEntry(release.artifacts.web.entry) : undefined;
    if (entry) origins.add(new URL(entry).origin);
  }
  return [...origins];
}

export const FEATURE_SELECTION_PATH = "/federation/feature-plugins.json";

export const BrowserFeatureSelection = Schema.Struct({
  format: Schema.Literal(1),
  selectedEditor: UiPluginSelection.fields.selectedEditor,
  selectedReplacement: UiPluginSelection.fields.selectedReplacement,
  plugins: Schema.Array(
    Schema.Struct({
      enabled: Schema.Boolean,
      release: Schema.Struct({
        ...BrowserUiPluginRelease.fields,
        effectVersion: ProviderPluginRelease.fields.effectVersion,
      }),
    }),
  ),
});
export type BrowserFeatureSelection = typeof BrowserFeatureSelection.Type;

/**
 * Project the same supported releases as the Node host, omitting Node-only features.
 */
export function projectBrowserFeatures(selection: ActiveFeatureSelection): BrowserFeatureSelection {
  return {
    format: 1,
    ...(selection.selectedEditor === undefined ? {} : { selectedEditor: selection.selectedEditor }),
    ...(selection.selectedReplacement === undefined
      ? {}
      : { selectedReplacement: selection.selectedReplacement }),
    plugins: selection.plugins.flatMap(({ enabled, release }) => {
      if ("operations" in release && !isHostedFeatureRelease(release)) return [];
      const browser = projectFeatureUiRelease(release);
      return browser
        ? [{ enabled, release: { ...browser, effectVersion: release.effectVersion } }]
        : [];
    }),
  };
}

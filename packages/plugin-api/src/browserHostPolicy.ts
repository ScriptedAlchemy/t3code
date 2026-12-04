import { decodeFeaturePluginSelection, toFeatureUiRelease } from "./featureRelease.ts";
import { compileBrowserOriginPolicy, decodeUiPluginSelection } from "./uiMetadata.ts";

/** Only the executing host's own distribution can configure its preview engine. */
export function browserHostPolicy(environment: Readonly<Record<string, string | undefined>>) {
  const ui = environment.T3CODE_UI_PLUGINS?.trim();
  const features = environment.T3CODE_FEATURE_PLUGINS?.trim();
  const plugins = ui ? [...decodeUiPluginSelection(JSON.parse(ui)).plugins] : [];
  if (features) {
    for (const { enabled, release } of decodeFeaturePluginSelection(JSON.parse(features)).plugins) {
      if (release.contributions.length > 0)
        plugins.push({ enabled, release: toFeatureUiRelease(release) });
    }
  }
  return compileBrowserOriginPolicy(plugins);
}

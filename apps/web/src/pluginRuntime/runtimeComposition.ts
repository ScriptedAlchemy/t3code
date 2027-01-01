import { initializeInstalledFeatures } from "../federation/featurePlugins";
import { getUiComposition } from "../federation/uiComposition";

/**
 * The installed plugins, composed with the same UI selection the web app uses, so the view
 * replacements web selects are the ones selected here.
 */
export async function composeRuntimePlugins(
  installed: unknown,
  uiSelection: string | undefined = import.meta.env.VITE_T3CODE_UI_PLUGINS?.trim() || undefined,
  loadRemote?: Parameters<typeof initializeInstalledFeatures>[2],
) {
  await initializeInstalledFeatures(uiSelection, installed, loadRemote);
  return getUiComposition();
}

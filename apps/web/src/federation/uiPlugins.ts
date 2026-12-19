import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import {
  decodeUiPluginSelection,
  validateUiPluginIdentity,
  validateUiReleaseCompatibility,
  type BrowserUiPluginRelease,
  type BrowserUiPluginSelection,
} from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

import { loadHostRemote } from "./host";
import { installUiComposition } from "./uiComposition";

type UiRelease = BrowserUiPluginRelease;
export type RemoteLoader = (release: UiRelease) => Promise<unknown>;

let initialization = 0;

const loadRemoteUi: RemoteLoader = (release) =>
  loadHostRemote({
    entry: release.artifacts.web.entry,
    expose: release.artifacts.web.expose,
  });

async function loadUi(
  release: UiRelease,
  loadRemote: RemoteLoader,
  validateRelease?: (release: UiRelease) => void,
) {
  validateUiReleaseCompatibility(release, uiHostCompatibility);
  validateRelease?.(release);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const module = await Promise.race([
      loadRemote(release),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("UI artifact loading timed out.")), 10_000);
      }),
    ]);
    validateUiPluginIdentity(module, release);
    return module;
  } finally {
    clearTimeout(timeout);
  }
}

/** Starts UI-only plugins. Feature-only contribution kinds are refused here. */
export async function initializeFederatedUiPlugins(input: unknown, loadRemote?: RemoteLoader) {
  return composeUiPlugins(
    decodeUiPluginSelection(typeof input === "string" ? JSON.parse(input) : input),
    loadRemote,
  );
}

/** Starts an already-decoded browser selection, including projected feature releases. */
export async function composeUiPlugins(
  selection: BrowserUiPluginSelection,
  loadRemote: RemoteLoader = loadRemoteUi,
  validateRelease?: (release: UiRelease) => void,
) {
  const registry = createComposerUiRegistry(selection);
  const generation = ++initialization;
  let dispose = () => registry.dispose();
  const loaded = await Promise.all(
    selection.plugins.map(async ({ enabled, release }) => {
      if (!enabled) return { release };
      try {
        return { release, module: await loadUi(release, loadRemote, validateRelease) };
      } catch (error) {
        return { release, error };
      }
    }),
  );
  // Timed-out or superseded loads never register contributions or run activation effects.
  if (generation === initialization) {
    for (const result of loaded) {
      if ("module" in result) {
        try {
          registry.register(result.release, result.module);
        } catch (error) {
          registry.markUnavailable(result.release.pluginId, error);
        }
      } else if ("error" in result) {
        registry.markUnavailable(result.release.pluginId, result.error);
      }
    }
    dispose = installUiComposition(registry);
  } else {
    registry.dispose();
  }
  return {
    registry,
    dispose: () => dispose(),
  };
}

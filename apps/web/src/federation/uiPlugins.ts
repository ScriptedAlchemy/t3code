import { createInstance } from "@module-federation/runtime";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import {
  decodeUiPluginSelection,
  validateUiPluginIdentity,
  validateUiReleaseCompatibility,
} from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

import { pluginBrowserEntry } from "./browserEntry";
import { installUiComposition } from "./uiComposition";
import { uiClientShares } from "./uiShares";

type UiRelease = ReturnType<typeof decodeUiPluginSelection>["plugins"][number]["release"];
type RemoteLoader = (release: UiRelease, index: number) => Promise<unknown>;

let initialization = 0;
export { getUiComposition } from "./uiComposition";

const loadRemoteUi: RemoteLoader = async (release, index) => {
  const name = `t3_ui_${index}`;
  const federation = createInstance({
    name: `t3_web_ui_host_${index}`,
    remotes: [
      { name, entry: pluginBrowserEntry(release.artifacts.web.entry, window.location.href) },
    ],
    shared: uiClientShares,
    shareStrategy: "loaded-first",
  });
  return federation.loadRemote(`${name}/${release.artifacts.web.expose.slice(2)}`);
};

async function loadUi(
  release: UiRelease,
  index: number,
  loadRemote: RemoteLoader,
  validateRelease?: (release: UiRelease) => void,
) {
  validateUiReleaseCompatibility(release, uiHostCompatibility);
  validateRelease?.(release);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const module = await Promise.race([
      loadRemote(release, index),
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

export async function initializeFederatedUiPlugins(
  input: unknown,
  loadRemote: RemoteLoader = loadRemoteUi,
  validateRelease?: (release: UiRelease) => void,
) {
  const selection = decodeUiPluginSelection(typeof input === "string" ? JSON.parse(input) : input);
  const registry = createComposerUiRegistry(selection);
  const generation = ++initialization;
  let dispose = () => registry.dispose();
  const loaded = await Promise.all(
    selection.plugins.map(async ({ enabled, release }, index) => {
      if (!enabled) return { release };
      try {
        return { release, module: await loadUi(release, index, loadRemote, validateRelease) };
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

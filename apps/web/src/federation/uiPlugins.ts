import { featureDependencyUnavailableKind } from "@t3tools/plugin-api/feature-dependency-plan";
import type { FeatureServiceImplementation } from "@t3tools/plugin-api/feature-services";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import {
  decodeUiPluginSelection,
  validateUiPluginIdentity,
  validateUiReleaseCompatibility,
} from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

import { loadHostRemote } from "./host";
import { installUiComposition } from "./uiComposition";
import { createWebServiceContainer } from "./webServices";

type UiRelease = ReturnType<typeof decodeUiPluginSelection>["plugins"][number]["release"];
type RemoteLoader = (release: UiRelease) => Promise<unknown>;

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
    const implementations = new Map<string, ReadonlyArray<FeatureServiceImplementation>>();
    const releaseIds = new Map<string, string>();
    const loadedPluginIds = new Set<string>();
    for (const result of loaded) {
      if ("module" in result) {
        try {
          registry.register(result.release, result.module);
          const plugin = validateUiPluginIdentity(result.module, result.release);
          loadedPluginIds.add(result.release.pluginId);
          if (plugin.providedServices !== undefined && plugin.providedServices.length > 0)
            implementations.set(result.release.pluginId, plugin.providedServices);
          releaseIds.set(result.release.pluginId, result.release.releaseId);
        } catch (error) {
          registry.markUnavailable(result.release.pluginId, error);
        }
      } else if ("error" in result) {
        registry.markUnavailable(result.release.pluginId, result.error);
      }
    }
    const services = createWebServiceContainer({
      // A disabled plugin is intentionally absent, not unavailable, so it is not planned.
      definitions: selection.plugins.filter(({ enabled }) => enabled).map(({ release }) => release),
      loaded: loadedPluginIds,
      implementations,
      releaseIds,
    });
    // A consumer whose web dependency plan is unavailable must not render; the registry records why.
    for (const [pluginId, entry] of services.plan.plugins) {
      if (entry.unavailable === undefined) continue;
      if (registry.getSnapshot().diagnostics.some((diagnostic) => diagnostic.pluginId === pluginId))
        continue;
      registry.markUnavailable(
        pluginId,
        new Error(entry.unavailable),
        featureDependencyUnavailableKind(entry.unavailable),
      );
    }
    dispose = installUiComposition(registry, services);
  } else {
    registry.dispose();
  }
  return {
    registry,
    dispose: () => dispose(),
  };
}

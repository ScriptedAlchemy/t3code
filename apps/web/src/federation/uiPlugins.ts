import {
  featureDependencyUnavailableKind,
  planFeatureDependencies,
} from "@t3tools/plugin-api/feature-dependency-plan";
import type { FeatureServiceImplementation } from "@t3tools/plugin-api/feature-services";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import {
  decodeUiPluginSelection,
  type UiPluginSelection,
  validateUiPluginIdentity,
  validateUiReleaseCompatibility,
} from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

import { loadHostRemote } from "./host";
import { installUiComposition, type ProjectWorkerExecutionEvidence } from "./uiComposition";
import { createWebServiceContainer } from "./webServices";

type UiRelease = ReturnType<typeof decodeUiPluginSelection>["plugins"][number]["release"];
type RemoteLoader = (release: UiRelease) => Promise<unknown>;
type ResolveFeature = (release: UiRelease) => ProjectWorkerExecutionEvidence | undefined;

let initialization = 0;

const loadRemoteUi: RemoteLoader = (release) =>
  loadHostRemote({
    entry: release.artifacts.web.entry,
    expose: release.artifacts.web.expose,
  });

async function loadUi(
  release: UiRelease,
  loadRemote: RemoteLoader,
  resolveFeature?: ResolveFeature,
) {
  validateUiReleaseCompatibility(release, uiHostCompatibility);
  const projectWorkerExecutionEvidence = resolveFeature?.(release);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const module = await Promise.race([
      loadRemote(release),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("UI artifact loading timed out.")), 10_000);
      }),
    ]);
    return {
      module,
      plugin: validateUiPluginIdentity(module, release),
      projectWorkerExecutionEvidence,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function prepareUiPlugins(selection: UiPluginSelection) {
  return { selection, registry: createComposerUiRegistry(selection) };
}

export async function initializeFederatedUiPlugins(input: unknown, loadRemote?: RemoteLoader) {
  const selection = decodeUiPluginSelection(typeof input === "string" ? JSON.parse(input) : input);
  return activateUiPlugins(prepareUiPlugins(selection), loadRemote);
}

export async function activateUiPlugins(
  { selection, registry }: ReturnType<typeof prepareUiPlugins>,
  loadRemote: RemoteLoader = loadRemoteUi,
  resolveFeature?: ResolveFeature,
) {
  const generation = ++initialization;
  let dispose = () => registry.dispose();
  const loaded = await Promise.all(
    selection.plugins.map(async ({ enabled, release }) => {
      if (!enabled) return { release };
      try {
        return { release, loaded: await loadUi(release, loadRemote, resolveFeature) };
      } catch (error) {
        return { release, error };
      }
    }),
  );
  // Timed-out or superseded loads never register contributions or run activation effects.
  if (generation === initialization) {
    const implementations = new Map<string, ReadonlyArray<FeatureServiceImplementation>>();
    const releaseIds = new Map<string, string>();
    const modules = new Map<string, { release: UiRelease } & Awaited<ReturnType<typeof loadUi>>>();
    for (const result of loaded) {
      if (result.loaded !== undefined) {
        modules.set(result.release.pluginId, { release: result.release, ...result.loaded });
      } else if ("error" in result) {
        registry.markUnavailable(result.release.pluginId, result.error);
      }
    }
    const definitions = selection.plugins
      .filter(({ enabled }) => enabled)
      .map(({ release }) => release);
    const plan = planFeatureDependencies(definitions, new Set(modules.keys()), "web");
    const entries = new Map(plan.plugins.map((entry) => [entry.pluginId, entry]));
    for (const entry of plan.plugins) {
      if (entry.unavailable !== undefined && modules.has(entry.pluginId))
        registry.markUnavailable(
          entry.pluginId,
          new Error(entry.unavailable),
          featureDependencyUnavailableKind(entry.unavailable),
        );
    }
    const activated = new Set<string>();
    for (const pluginId of plan.order) {
      const entry = entries.get(pluginId)!;
      if (entry.unavailable !== undefined) continue;
      const missing = entry.services.find(
        (service) =>
          service.required && service.provider && !activated.has(service.provider.pluginId),
      );
      if (missing) {
        registry.markUnavailable(
          pluginId,
          new Error(`unavailable-provider:${missing.localId}`),
          "unavailable-provider",
        );
        continue;
      }
      const { release, module, plugin } = modules.get(pluginId)!;
      try {
        registry.register(release, module);
      } catch {
        // register records the activation diagnostic and runs its cleanup.
        continue;
      }
      activated.add(pluginId);
      if (plugin.providedServices?.length) implementations.set(pluginId, plugin.providedServices);
      releaseIds.set(pluginId, release.releaseId);
    }
    const services = createWebServiceContainer({
      definitions,
      loaded: activated,
      implementations,
      releaseIds,
    });
    const evidencePanels = new Map(
      [...registry.getSnapshot().workspacePanels, ...registry.getSnapshot().pages].flatMap(
        (entry) => {
          const evidence = modules.get(entry.pluginId)?.projectWorkerExecutionEvidence;
          return evidence === undefined ? [] : [[entry.instanceId, evidence] as const];
        },
      ),
    );
    dispose = installUiComposition(registry, services, evidencePanels);
  } else {
    registry.dispose();
  }
  return {
    registry,
    dispose: () => dispose(),
  };
}

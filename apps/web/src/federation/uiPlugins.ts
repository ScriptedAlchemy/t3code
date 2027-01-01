import {
  featureDependencyUnavailableKind,
  planFeatureDependencies,
} from "@t3tools/plugin-api/feature-dependency-plan";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import {
  decodeUiPluginSelection,
  validateUiPluginIdentity,
  validateUiReleaseCompatibility,
  type BrowserUiPluginRelease,
  type BrowserUiPluginSelection,
} from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { createElement, use, type ComponentType, type ElementType } from "react";

import { hasRequiredWebServices } from "./featureClient";
import { loadHostRemote } from "./host";
import { installUiComposition, WebServiceAdmission } from "./uiComposition";
import { createWebServiceContainer, type WebServicePlugin } from "./webServices";

type UiRelease = BrowserUiPluginRelease;
export type RemoteLoader = (release: UiRelease) => Promise<unknown>;

let initialization = 0;

const loadRemoteUi: RemoteLoader = (release) =>
  loadHostRemote({
    entry: release.artifacts.web.entry,
    expose: release.artifacts.web.expose,
  });

// Registration is shared across owners. Only the mounted contribution depends on this session.
function requireWebServices(pluginId: string, Component: ElementType) {
  return function ServiceContribution(props: { readonly Original?: ComponentType }) {
    const blocked = use(WebServiceAdmission);
    if (blocked === null || blocked.has(pluginId))
      return props.Original ? createElement(props.Original) : null;
    return createElement(Component, props);
  };
}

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
    const plugin = validateUiPluginIdentity(module, release);
    // A remote can mutate its exports while another plugin loads or activates.
    const implementations = release.providedServices?.length ? plugin.providedServices! : [];
    if (!release.requiredServices?.length) return { module, implementations };
    const contributions = plugin.contributions.map((entry) =>
      "Component" in entry
        ? { ...entry, Component: requireWebServices(release.pluginId, entry.Component) }
        : entry,
    );
    const views =
      plugin.views &&
      Object.fromEntries(
        Object.entries(plugin.views).map(([localId, view]) => [
          localId,
          { ...view, Component: requireWebServices(release.pluginId, view.Component) },
        ]),
      );
    return {
      module: { uiPlugin: { ...plugin, contributions, ...(views && { views }) } },
      implementations,
    };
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
  const registry = createComposerUiRegistry(selection, hasRequiredWebServices);
  const generation = ++initialization;
  let dispose = () => registry.dispose();
  const loaded = await Promise.all(
    selection.plugins.map(async ({ enabled, release }) => {
      if (!enabled) return { release };
      try {
        return { release, loaded: await loadUi(release, loadRemote, validateRelease) };
      } catch (error) {
        return { release, error };
      }
    }),
  );
  // Timed-out or superseded loads never register contributions or run activation effects.
  if (generation === initialization) {
    const modules = new Map<string, NonNullable<(typeof loaded)[number]["loaded"]>>();
    for (const result of loaded) {
      if (result.loaded !== undefined) modules.set(result.release.pluginId, result.loaded);
      else if ("error" in result) registry.markUnavailable(result.release.pluginId, result.error);
    }
    // Collect, validate and plan before any activation: a consumer whose required web service
    // cannot be satisfied never runs, and providers activate before their consumers.
    const releases = new Map(selection.plugins.map(({ release }) => [release.pluginId, release]));
    const plan = planFeatureDependencies(
      selection.plugins.flatMap(({ enabled, release }) => (enabled ? [release] : [])),
      new Set(modules.keys()),
      "web",
    );
    for (const { pluginId, unavailable } of plan.plugins) {
      if (unavailable !== undefined && modules.has(pluginId))
        registry.markUnavailable(
          pluginId,
          new Error(unavailable),
          featureDependencyUnavailableKind(unavailable),
        );
    }
    const planned = new Map(plan.plugins.map((entry) => [entry.pluginId, entry]));
    const services: WebServicePlugin[] = [];
    const activated = new Set<string>();
    // Providers start before consumers. Without services the selection order stays as declared.
    const admitted = new Set(plan.order);
    const order = plan.plugins.some(({ services }) => services.length > 0)
      ? plan.order
      : selection.plugins.flatMap(({ release: { pluginId } }) =>
          admitted.has(pluginId) ? [pluginId] : [],
        );
    for (const pluginId of order) {
      const entry = planned.get(pluginId)!;
      const missing = entry.services.find(
        ({ required, provider }) =>
          required && provider !== undefined && !activated.has(provider.pluginId),
      );
      if (missing !== undefined) {
        registry.markUnavailable(
          pluginId,
          new Error(`unavailable-provider:${missing.localId}`),
          "unavailable-provider",
        );
        continue;
      }
      const release = releases.get(pluginId)!;
      const { module, implementations } = modules.get(pluginId)!;
      try {
        registry.register(release, module);
      } catch (error) {
        registry.markUnavailable(pluginId, error);
        continue;
      }
      activated.add(pluginId);
      services.push({
        pluginId,
        releaseId: release.releaseId,
        services: entry.services,
        hasComposerValidator: release.contributions.some(
          ({ kind }) => kind === "composer.intent.validate",
        ),
        implementations,
      });
    }
    dispose = installUiComposition(registry, createWebServiceContainer(services));
  } else {
    registry.dispose();
  }
  return {
    registry,
    dispose: () => dispose(),
  };
}

import {
  createClientServiceContainer,
  type ClientServiceContainer,
  type ClientServicePlugin,
} from "@t3tools/client-runtime/client-feature-services";
import { planFeatureDependencies } from "@t3tools/plugin-api/feature-dependency-plan";
import type { NativeRuntimeIdentity } from "@t3tools/plugin-api/native";
import { createNativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import {
  declaresNativeServices,
  decodeNativePluginSelection,
  validateNativeCompatibility,
  type NativeHostCompatibility,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";

export function initializeNativePluginRuntime(
  input: unknown,
  host: NativeHostCompatibility,
  identity: NativeRuntimeIdentity,
  load: (release: NativePluginRelease) => Promise<unknown>,
) {
  const selection = decodeNativePluginSelection(input);
  const registry = createNativePluginRegistry(selection, identity);
  let disposed = false;
  let services: ClientServiceContainer | undefined;
  const cancelLoads = new Set<() => void>();
  const refuse = (pluginId: string, reason: string) => {
    console.warn(`Native plugin ${pluginId} is unavailable: ${reason}`);
    registry.markUnavailable(pluginId);
  };
  const loadRelease = async (release: NativePluginRelease) => {
    try {
      validateNativeCompatibility(release, host);
    } catch (error) {
      refuse(release.pluginId, error instanceof Error ? error.message : "incompatible release");
      return undefined;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    try {
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(new Error("Native plugin selection was disposed."));
        cancelLoads.add(cancel);
      });
      const module = await Promise.race([
        Promise.resolve().then(() => {
          if (disposed) throw new Error("Native plugin selection was disposed.");
          return load(release);
        }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Native artifact loading timed out.")),
            10_000,
          );
        }),
        cancelled,
      ]);
      return disposed ? undefined : { module };
    } catch {
      if (!disposed) registry.markUnavailable(release.pluginId);
      return undefined;
    } finally {
      clearTimeout(timeout);
      if (cancel) cancelLoads.delete(cancel);
    }
  };
  const register = (release: NativePluginRelease, module: unknown) => {
    try {
      return registry.register(release, module);
    } catch {
      registry.markUnavailable(release.pluginId);
      return undefined;
    }
  };
  // Their pages stay loading until every participant settles, so a page never opens ahead of its providers.
  const composeServices = async (participants: ReadonlyArray<NativePluginRelease>) => {
    const modules = new Map<string, unknown>();
    await Promise.all(
      participants.map(async (release) => {
        const loaded = await loadRelease(release);
        if (loaded) modules.set(release.pluginId, loaded.module);
      }),
    );
    if (disposed) return;
    const plan = planFeatureDependencies(participants, new Set(modules.keys()), "native");
    for (const { pluginId, unavailable } of plan.plugins)
      if (unavailable !== undefined && modules.has(pluginId)) refuse(pluginId, unavailable);
    const releases = new Map(participants.map((release) => [release.pluginId, release]));
    const planned = new Map(plan.plugins.map((entry) => [entry.pluginId, entry.services]));
    const activated = new Map<string, ClientServicePlugin>();
    for (const pluginId of plan.order) {
      const release = releases.get(pluginId)!;
      const bindings = planned.get(pluginId)!;
      const missing = bindings.find(
        ({ required, provider }) => required && provider && !activated.has(provider.pluginId),
      );
      if (missing) {
        refuse(pluginId, `unavailable-provider:${missing.localId}`);
        continue;
      }
      const implementations = register(release, modules.get(pluginId));
      if (implementations === undefined) continue;
      activated.set(pluginId, {
        pluginId,
        releaseId: release.releaseId,
        services: bindings,
        implementations,
        isActive: () => registry.isActive(pluginId, release.releaseId),
      });
    }
    services = createClientServiceContainer([...activated.values()]);
    registry.subscribe(services.stopWithdrawn);
  };
  const enabled = selection.plugins.flatMap((entry) => (entry.enabled ? [entry.release] : []));
  const ready = Promise.all([
    composeServices(enabled.filter(declaresNativeServices)),
    ...enabled
      .filter((release) => !declaresNativeServices(release))
      .map(async (release) => {
        const loaded = await loadRelease(release);
        if (loaded) register(release, loaded.module);
      }),
  ]).then(() => undefined);
  return {
    registry,
    ready,
    /** Undefined until every release that declares services has settled. */
    services: () => services,
    dispose() {
      disposed = true;
      for (const cancel of cancelLoads) cancel();
      registry.dispose();
      void services?.dispose();
    },
  };
}

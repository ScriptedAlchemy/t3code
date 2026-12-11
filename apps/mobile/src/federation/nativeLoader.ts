import {
  createClientServiceContainer,
  type ClientServiceContainer,
} from "@t3tools/client-runtime/client-feature-services";
import type { NativeRuntimeIdentity } from "@t3tools/plugin-api/native";
import { createNativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import {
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
  const ready = Promise.all(
    selection.plugins
      .filter(({ enabled }) => enabled)
      .map(async ({ release }) => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let cancel: (() => void) | undefined;
        try {
          validateNativeCompatibility(release, host);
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
          if (!disposed) registry.register(release, module);
        } catch {
          if (!disposed) registry.markUnavailable(release.pluginId);
        } finally {
          clearTimeout(timeout);
          if (cancel) cancelLoads.delete(cancel);
        }
      }),
  ).then(() => {
    if (disposed) return;
    services = createClientServiceContainer({ target: "native", ...registry.serviceCatalog() });
    for (const [pluginId, entry] of services.plan.plugins)
      if (entry.unavailable !== undefined) registry.markUnavailable(pluginId);
  });
  return {
    registry,
    ready,
    services: ready.then(() => services),
    dispose() {
      disposed = true;
      for (const cancel of cancelLoads) cancel();
      registry.dispose();
      void services?.dispose();
    },
  };
}

import {
  nativeApiIdentity,
  type NativePlugin,
  type NativePluginPage,
  type NativeRuntimeIdentity,
} from "./native.ts";
import type { NativePluginRelease, NativePluginSelection } from "./nativeRelease.ts";
import {
  validateFeatureServiceImplementations,
  type FeatureServiceImplementation,
} from "./featureServices.ts";

export interface NativePageEntry {
  readonly release: NativePluginRelease;
  readonly declaration: NativePluginRelease["pages"][number];
  readonly status: "loading" | "available" | "unavailable";
  readonly page?: NativePluginPage;
}

export function createNativePluginRegistry(
  selection: NativePluginSelection,
  runtime: NativeRuntimeIdentity,
) {
  const listeners = new Set<() => void>();
  let disposed = false;
  const loaded = new Map<
    string,
    {
      readonly release: NativePluginRelease;
      readonly services: readonly FeatureServiceImplementation[];
    }
  >();
  let snapshot: readonly NativePageEntry[] = selection.plugins.flatMap(({ enabled, release }) =>
    enabled
      ? release.pages.map((declaration) => ({ release, declaration, status: "loading" as const }))
      : [],
  );
  const publish = (next: readonly NativePageEntry[]) => {
    snapshot = next;
    for (const notify of listeners) notify();
  };
  const unavailable = (pluginId: string) => {
    loaded.delete(pluginId);
    if (!disposed)
      publish(
        snapshot.map((entry) =>
          entry.release.pluginId === pluginId
            ? { release: entry.release, declaration: entry.declaration, status: "unavailable" }
            : entry,
        ),
      );
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isActive: (pluginId: string, releaseId: string) =>
      !disposed && loaded.get(pluginId)?.release.releaseId === releaseId,
    serviceCatalog: () => ({
      definitions: selection.plugins.filter(({ enabled }) => enabled).map(({ release }) => release),
      loaded: new Set(loaded.keys()),
      implementations: new Map(
        [...loaded].map(([pluginId, plugin]) => [pluginId, plugin.services]),
      ),
      releaseIds: new Map(
        [...loaded].map(([pluginId, plugin]) => [pluginId, plugin.release.releaseId]),
      ),
    }),
    markUnavailable: unavailable,
    register(release: NativePluginRelease, module: unknown) {
      if (
        disposed ||
        !selection.plugins.some((entry) => entry.enabled && entry.release === release)
      )
        throw new Error("Native selection is no longer active.");
      const candidate = (module as { readonly nativePlugin?: NativePlugin } | null)?.nativePlugin;
      if (
        !candidate ||
        candidate.api !== nativeApiIdentity ||
        candidate.pluginId !== release.pluginId ||
        candidate.releaseId !== release.releaseId ||
        candidate.hostApiVersion !== release.hostApiVersion
      )
        throw new Error("Native plugin identity is incompatible.");
      if (
        !candidate.runtime ||
        candidate.runtime.react !== runtime.react ||
        candidate.runtime.reactNative !== runtime.reactNative ||
        candidate.runtime.effect !== runtime.effect
      )
        throw new Error(
          "Native plugin must share the host React, React Native and Effect runtimes.",
        );
      if (
        !Array.isArray(candidate.pages) ||
        candidate.pages.length !== release.pages.length ||
        new Set(candidate.pages.map((page) => page.localId)).size !== candidate.pages.length
      )
        throw new Error("Native plugin page declarations do not match.");
      for (const page of candidate.pages) {
        if (
          !release.pages.some((declaration) => declaration.localId === page.localId) ||
          typeof page.Component !== "function" ||
          (page.decodeParameters !== undefined && typeof page.decodeParameters !== "function")
        )
          throw new Error("Native plugin contains an invalid page.");
      }
      const services = validateFeatureServiceImplementations(
        candidate.services,
        release.providedServices,
        "native",
      );
      loaded.set(release.pluginId, { release, services });
      publish(
        snapshot.map((entry) =>
          entry.release === release
            ? {
                ...entry,
                status: "available",
                page: candidate.pages.find((page) => page.localId === entry.declaration.localId)!,
              }
            : entry,
        ),
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      loaded.clear();
      publish(
        snapshot.map((entry) => ({
          release: entry.release,
          declaration: entry.declaration,
          status: "unavailable",
        })),
      );
      listeners.clear();
    },
  };
}

export type NativePluginRegistry = ReturnType<typeof createNativePluginRegistry>;

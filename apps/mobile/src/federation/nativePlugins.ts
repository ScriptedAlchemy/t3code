import { getInstance } from "@module-federation/runtime";
import {
  createNativePluginRegistry,
  type NativePageEntry,
} from "@t3tools/plugin-api/native-registry";
import {
  NATIVE_PLUGIN_API_VERSION,
  NATIVE_PLUGIN_CAPABILITIES,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import effectPackage from "effect/package.json";
import * as Effect from "effect/Effect";
import { nativeApplicationVersion } from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { createElement, useSyncExternalStore, version as reactVersion } from "react";
import { Platform, View } from "react-native";
import reactNativePackage from "react-native/package.json";

import { initializeNativePluginRuntime } from "./nativeLoader";
import { keepRemoteBundlesOnDevice } from "./remoteBundles";
import { resolveNativeRuntimeVersion } from "./runtimeVersion";

const identity = { react: createElement, reactNative: View, effect: Effect.succeed };
// Held together, so an install cannot replace the registry and leave its services behind.
let installed: Pick<ReturnType<typeof initializeNativePluginRuntime>, "registry" | "services"> = {
  registry: createNativePluginRegistry({ format: 1, plugins: [] }, identity),
  services: () => undefined,
};
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
let observe = installed.registry.subscribe(notify);
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => installed.registry.getSnapshot();

export const nativePluginRuntimeVersion = resolveNativeRuntimeVersion({
  reported: Updates.runtimeVersion,
  configured: Constants.expoConfig?.runtimeVersion,
  appVersion: nativeApplicationVersion,
  isDev: __DEV__,
  embedded: process.env.EXPO_PUBLIC_T3CODE_NATIVE_RUNTIME_VERSION,
});

export const currentNativePluginRegistry = () => installed.registry;
export const currentNativePluginServices = () => installed.services();
export const useNativePluginPages = (): readonly NativePageEntry[] =>
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

let kept: ReturnType<typeof keepRemoteBundlesOnDevice> | undefined;

async function loadNativePlugin(release: NativePluginRelease): Promise<unknown> {
  const runtime = getInstance();
  if (!runtime) throw new Error("Native federation has not initialized.");
  // Before the first load, so no plugin's code reaches the package's own download path.
  kept ??= keepRemoteBundlesOnDevice(runtime);
  kept.select(release.artifact.entry);
  runtime.registerRemotes([{ name: release.artifact.container, entry: release.artifact.entry }]);
  return runtime.loadRemote(`${release.artifact.container}/${release.artifact.expose.slice(2)}`);
}

export function installNativePlugins(): () => void {
  const configured = process.env.EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS?.trim();
  if (!configured) return () => {};
  try {
    const runtime = initializeNativePluginRuntime(
      JSON.parse(configured),
      {
        hostApiVersion: NATIVE_PLUGIN_API_VERSION,
        reactVersion,
        reactNativeVersion: reactNativePackage.version,
        effectVersion: effectPackage.version,
        runtimeVersion: nativePluginRuntimeVersion,
        platform: Platform.OS,
        capabilities: NATIVE_PLUGIN_CAPABILITIES,
      },
      identity,
      loadNativePlugin,
    );
    observe();
    installed.registry.dispose();
    installed = runtime;
    observe = installed.registry.subscribe(notify);
    notify();
    // Every selected plugin has asked for its code by now, so what is left over belongs to none.
    void runtime.ready.then(() => kept?.prune()).catch(() => undefined);
    return () => {
      runtime.dispose();
    };
  } catch {
    console.warn("Native plugin selection is invalid; the built-in application remains available.");
    return () => {};
  }
}

import * as Linking from "expo-linking";

import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";
import { createNativePageRestoration } from "./nativePageRestoration";

export const hasNativePluginSelection = () =>
  Boolean(process.env.EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS?.trim());

export const { recordNativePluginPage, launchNativePluginPage } = createNativePageRestoration({
  hasSelection: hasNativePluginSelection,
  load: async () => (await loadPreferences()).nativePluginPage,
  save: (nativePluginPage) => savePreferencesPatch({ nativePluginPage }),
  link: (path) => `${Linking.createURL("/")}${path.slice(1)}`,
});

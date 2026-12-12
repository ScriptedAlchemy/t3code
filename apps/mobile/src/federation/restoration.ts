import * as Linking from "expo-linking";

import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";
import { createNativePageRestoration } from "./restorationCore";

const restoration = createNativePageRestoration({
  load: loadPreferences,
  save: savePreferencesPatch,
  appUrl: () => Linking.createURL("/"),
});

export const recordNativePluginPage = restoration.record;
export const launchNativePluginPage = restoration.launchUrl;

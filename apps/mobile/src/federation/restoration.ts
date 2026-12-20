import type { NavigationState } from "@react-navigation/native";
import {
  decodeNativePageRouteParams,
  nativePagePath,
  type NativePageRouteParams,
} from "@t3tools/plugin-api/native-release";
import * as Linking from "expo-linking";

import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";

let lastRecorded: string | undefined;

export function recordNativePluginPage(state: NavigationState | undefined): void {
  // Launching without a selection must not clear the saved page; only a dismissal
  // in a selected build (navigating away from the page) clears it.
  if (!process.env.EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS?.trim()) return;
  if (!state) return;
  const current = state.routes[state.index];
  if (current?.name === "NativePluginSheet") return;
  try {
    const target =
      current?.name === "NativePluginPage"
        ? decodeNativePageRouteParams(current.params as NativePageRouteParams)
        : null;
    const encoded = JSON.stringify(target);
    if (encoded === lastRecorded) return;
    lastRecorded = encoded;
    void savePreferencesPatch({ nativePluginPage: target }).catch(() => {
      lastRecorded = undefined;
    });
  } catch {
    /* Invalid deep-link state is not saved. */
  }
}

export async function launchNativePluginPage(): Promise<string | null> {
  // A build without a native selection has no page to restore.
  if (!process.env.EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS?.trim()) return null;
  try {
    const { nativePluginPage } = await loadPreferences();
    if (!nativePluginPage) return null;
    return `${Linking.createURL("/")}${nativePagePath(nativePluginPage, "page").slice(1)}`;
  } catch {
    return null;
  }
}

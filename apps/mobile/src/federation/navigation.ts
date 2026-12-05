import { StackActions } from "@react-navigation/native";
import type { NativePageEntry } from "@t3tools/plugin-api/native-registry";
import {
  nativePageRouteParams,
  type NativePageRouteParams,
  type NativePageParameters,
  type NativePluginScope,
} from "@t3tools/plugin-api/native-release";

import { rootNavigationRef, whenRootNavigationReady } from "../lib/rootNavigation";
import { currentNativePluginRegistry } from "./nativePlugins";

export function openNativePage(
  entry: NativePageEntry,
  scope: NativePluginScope,
  parameters?: NativePageParameters,
): boolean {
  const registry = currentNativePluginRegistry();
  if (!registry.isActive(entry.release.pluginId, entry.release.releaseId)) return false;
  const { environmentId, projectId, threadId } = scope;
  let params: NativePageRouteParams;
  try {
    params = nativePageRouteParams({
      pluginId: entry.release.pluginId,
      pageId: entry.declaration.localId,
      ...(environmentId ? { environmentId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(parameters ? { parameters } : {}),
    });
  } catch {
    return false;
  }
  whenRootNavigationReady(() => {
    if (
      currentNativePluginRegistry() !== registry ||
      !registry.isActive(entry.release.pluginId, entry.release.releaseId)
    )
      return;
    rootNavigationRef.dispatch(
      StackActions.push(
        entry.declaration.presentation === "sheet" ? "NativePluginSheet" : "NativePluginPage",
        params,
      ),
    );
  });
  return true;
}

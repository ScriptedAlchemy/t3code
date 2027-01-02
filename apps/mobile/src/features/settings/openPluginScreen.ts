import { CommonActions, StackActions } from "@react-navigation/native";
import {
  type PluginScreenTarget,
  reopenPluginScreen,
} from "@t3tools/client-runtime/pluginCatalog/screens";

import { rootNavigationRef } from "../../lib/rootNavigation";

/**
 * Opens a plugin's screen on the app's own stack. One with a live `view` that is already open there
 * takes the new target and keeps its mounted page. `add` says how a new one joins the stack.
 */
export function openPluginScreen(
  target: PluginScreenTarget,
  view: true | undefined,
  add: "push" | "replace" = "push",
): void {
  // The focused navigator can be another one: the iOS sidebar's own stack cannot show app pages.
  const state = rootNavigationRef.getRootState();
  const reopened = view && state && reopenPluginScreen(state, "SettingsPluginScreen", target);
  rootNavigationRef.dispatch({
    ...(reopened
      ? CommonActions.reset(reopened)
      : StackActions[add]("SettingsPluginScreen", target)),
    target: state?.key,
  });
}

import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";

import { setAppearanceMode } from "../hooks/useTheme";

/** Shows the page in the app's appearance, override included, rather than the system default. */
export function applyRuntimeTheme(theme: "light" | "dark"): void {
  if (!setAppearanceMode(theme))
    document.documentElement.classList.toggle("dark", theme === "dark");
}

/**
 * Follows the app's appearance for the life of the page: the mount's, then each change the host
 * sends. The page restyles in place, so its selection and pending work stay.
 */
export function followRuntimeTheme(
  bridge: Pick<PluginRuntimeClient, "onTheme">,
  initial: "light" | "dark",
): () => void {
  applyRuntimeTheme(initial);
  return bridge.onTheme(applyRuntimeTheme);
}

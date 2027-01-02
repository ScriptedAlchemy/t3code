/** Where the server serves the plugin runtime page, as `pluginRuntimeUrl` builds it. */
export const PLUGIN_RUNTIME_PAGE_PATH = "/plugin-runtime.html";

/**
 * Whether this document is the plugin runtime page: what a phone's web view loads to draw a
 * plugin's browser contribution. It holds no session and reaches its host only through the bridge.
 */
export function isPluginRuntimePage(): boolean {
  return window.location.pathname === PLUGIN_RUNTIME_PAGE_PATH;
}

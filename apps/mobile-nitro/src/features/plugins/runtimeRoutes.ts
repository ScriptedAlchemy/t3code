import type { PluginRuntimeSurface } from "@t3tools/client-runtime/pluginRuntime/protocol";

import type { DetailRoutes } from "../../routes.ts";

/** The screen that mounts each runtime surface. A new surface fails type checking until it has one. */
export const PLUGIN_RUNTIME_ROUTES = {
  "pull-request.code-view": "PullRequestCodeView",
  // Host views mount beside the native view they arrange: the thread's linked pull requests.
  view: "ThreadPullRequests",
  "settings.page": "PluginSettingsPage",
  "navigation.page": "PluginPage",
} as const satisfies Record<PluginRuntimeSurface, keyof DetailRoutes>;

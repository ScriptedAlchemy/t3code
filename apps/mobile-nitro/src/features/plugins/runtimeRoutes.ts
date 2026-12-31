import type { PluginRuntimeSurface } from "@t3tools/client-runtime/pluginRuntime/protocol";

import type { TabStackRoutes } from "../../routes.ts";

/** The screen that mounts each runtime surface. A new surface fails type checking until it has one. */
export const PLUGIN_RUNTIME_ROUTES = {
  "pull-request.code-view": "PullRequestCodeView",
  // Host views mount beside the native view they arrange: the thread's linked pull requests.
  view: "ThreadPullRequests",
  "settings.page": "PluginSettingsPage",
  "navigation.page": "PluginPage",
  // Commands run headless from the thread composer's plugin menu, against its draft.
  command: "Thread",
  // Sidebar collections run out of sight beside the thread list they arrange.
  "sidebar.collection": "Chats",
  // A search runs in its own screen and opens each result through the page route above.
  "search.source": "PluginSearch",
} as const satisfies Record<PluginRuntimeSurface, keyof TabStackRoutes>;

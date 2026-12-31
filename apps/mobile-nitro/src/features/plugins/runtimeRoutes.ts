import type { PluginRuntimeHostedKind } from "@t3tools/client-runtime/pluginRuntime/protocol";

import type { SettingsRoutes, TabStackRoutes } from "../../routes.ts";

/**
 * The screen that places each hosted kind. A kind the runtime hosts fails type checking until a
 * real screen here places it.
 */
export const PLUGIN_RUNTIME_ROUTES = {
  "pull-request.code-view": "PullRequestCodeView",
  // Host views mount beside the native view they arrange: the thread's linked pull requests.
  "view.contribution:thread.linked-items": "ThreadPullRequests",
  "view.decorator:thread.linked-items": "ThreadPullRequests",
  "view.replacement:thread.linked-items": "ThreadPullRequests",
  // A file's actions open one contribution at a time over the file it read.
  "view.contribution:file.preview.actions": "FilePreviewActions",
  // File preview contributions open the same way, over the same read.
  "view.contribution:file.preview": "FilePreviewActions",
  // A file a plugin decorates or replaces opens over web's source viewer on the file screen.
  "view.decorator:file.preview": "ThreadFile",
  "view.replacement:file.preview": "ThreadFile",
  // Each settings section's contributions sit with it, on the Settings screen that shows it.
  "view.contribution:settings.section": "Settings",
  "settings.page": "PluginSettingsPage",
  "navigation.page": "PluginPage",
  // Commands run headless from the thread composer's plugin menu, against its draft.
  command: "Thread",
  // Intent hooks run headless from the thread composer's send, against that send.
  "composer.intent.prepare": "Thread",
  "composer.intent.validate": "Thread",
  // Codecs read a send's plugin records again, and fill the plugin context picker, from it too.
  "composer.context.codec": "Thread",
  // A plugin's toolbar and editor draw over the thread composer, which keeps the draft and send.
  toolbar: "Thread",
  // Sidebar collections run out of sight beside the thread list they arrange.
  "sidebar.collection": "Chats",
  // A search runs in its own screen and opens each result through the page route above.
  "search.source": "PluginSearch",
  // Browser extensions open beside the thread browser's stream, from its bar.
  "browser.toolbar": "ThreadBrowserPreview",
  "browser.menu": "ThreadBrowserPreview",
  "browser.panel": "ThreadBrowserPreview",
  // A project's workspace panels: one page per panel, switched, closed and reopened there.
  "workspace.panel": "PluginWorkspacePanels",
  // Settings sections sit on the Settings tab's own stack.
} as const satisfies Record<PluginRuntimeHostedKind, keyof TabStackRoutes | keyof SettingsRoutes>;

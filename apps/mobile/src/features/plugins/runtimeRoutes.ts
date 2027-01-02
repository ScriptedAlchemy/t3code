import {
  type PluginRuntimePlacements,
  pluginRuntimeRoutes,
} from "@t3tools/client-runtime/pluginRuntime/protocol";

/**
 * The workspace's thread sidebar, beside whichever route is open on a wide screen. Only
 * `WorkspaceSidebarCollections` mounts it, so dropping that mount leaves its module unused.
 */
export const WORKSPACE_SIDEBAR = "workspace-sidebar";

/** The app's root, beside every route: only `PluginDraftHistories` mounts there. */
export const APP_ROOT = "app-root";

/**
 * Every real place each hosted kind mounts: the routes whose screens mount it, and any named place
 * beside them. A kind the runtime hosts fails type checking until it has one.
 */
export const PLUGIN_RUNTIME_PLACEMENTS = {
  "pull-request.code-view": ["PullRequestCodeView"],
  // Host views mount beside the native view they arrange: the thread's linked pull requests.
  "view.contribution:thread.linked-items": ["ThreadPullRequests"],
  "view.decorator:thread.linked-items": ["ThreadPullRequests"],
  "view.replacement:thread.linked-items": ["ThreadPullRequests"],
  // A thread's details, and a new thread's, draw them natively with their plugin views below.
  "view.contribution:thread.details": ["ThreadDetails", "DraftThreadDetails"],
  "view.decorator:thread.details": ["ThreadDetails", "DraftThreadDetails"],
  "view.replacement:thread.details": ["ThreadDetails", "DraftThreadDetails"],
  // A file's actions open one contribution at a time over the file it read.
  "view.contribution:file.preview.actions": ["FilePreviewActions"],
  // Views that wrap or replace a file's actions open them together there, composed as on web.
  "view.decorator:file.preview.actions": ["FilePreviewActions"],
  "view.replacement:file.preview.actions": ["FilePreviewActions"],
  // File preview contributions open the same way, over the same read.
  "view.contribution:file.preview": ["FilePreviewActions"],
  // A file a plugin decorates or replaces opens over web's source viewer on the file screen.
  "view.decorator:file.preview": ["ThreadFile"],
  "view.replacement:file.preview": ["ThreadFile"],
  // Each settings section's views sit with it, on the Settings screen that shows it.
  "view.contribution:settings.section": ["Settings"],
  "view.decorator:settings.section": ["Settings"],
  "view.replacement:settings.section": ["Settings"],
  "settings.page": ["SettingsPluginPage"],
  // The native page route: one deep link and back stack, whichever remote draws the page.
  "navigation.page": ["NativePluginPage"],
  // Commands, send intent hooks and a plugin's composer toolbar run with the thread composer, which
  // keeps the draft and send: on the thread route (a new draft included) and on the thread maximized
  // from the inspector.
  command: ["Thread", "ThreadInspectorFullscreen"],
  "composer.intent.prepare": ["Thread", "ThreadInspectorFullscreen"],
  "composer.intent.validate": ["Thread", "ThreadInspectorFullscreen"],
  // Codecs read a send's plugin records again, and fill the plugin context picker, there too.
  "composer.context.codec": ["Thread", "ThreadInspectorFullscreen"],
  toolbar: ["Thread", "ThreadInspectorFullscreen"],
  // A project's workspace panels: one page per panel, switched, closed and reopened there.
  "workspace.panel": ["WorkspacePanels"],
  // A plugin screen's live view, under the screen's own list.
  "screen.view": ["SettingsPluginScreen"],
  // Sidebar collections run out of sight beside the thread list they arrange: Home's, and the
  // workspace sidebar's on a wide screen.
  "sidebar.collection": ["Home", WORKSPACE_SIDEBAR],
  // Each environment's draft history runs headless at the app's root, for every composer.
  "composer.drafts": [APP_ROOT],
  // A search runs in its own sheet and opens each result through the page route above.
  "search.source": ["PluginSearch"],
  // Browser extensions open beside the thread browser's stream, from its bar.
  "browser.toolbar": ["ThreadBrowserPreview"],
  "browser.menu": ["ThreadBrowserPreview"],
  "browser.panel": ["ThreadBrowserPreview"],
} as const satisfies PluginRuntimePlacements<
  keyof ReactNavigation.RootParamList | typeof WORKSPACE_SIDEBAR | typeof APP_ROOT
>;

/** The route that opens each hosted kind: its first placement. */
export const PLUGIN_RUNTIME_ROUTES = pluginRuntimeRoutes(PLUGIN_RUNTIME_PLACEMENTS);

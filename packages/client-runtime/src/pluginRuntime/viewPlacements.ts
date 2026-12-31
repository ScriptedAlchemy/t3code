import type { PluginSurfaceKind } from "@t3tools/plugin-api/surface-parity";
import type { UiViewName } from "@t3tools/plugin-api/ui";

type ViewKind = "view.contribution" | "view.decorator" | "view.replacement";

/**
 * The plugin view kinds both mobile clients host on each view surface. A kind is listed only once
 * both apps mount it. The runtime's hosted kinds, and so the parity table, must list exactly these.
 */
export const MOBILE_VIEW_PLACEMENTS = {
  // A strip beside the native list, which applies the views' arrangement to its own rows.
  "thread.linked-items": ["view.contribution", "view.decorator", "view.replacement"],
  // Listed under the file and opened one at a time over the text the client read.
  "file.preview.actions": ["view.contribution"],
  // Contributions are listed under the file and opened one at a time, as file actions are. A file
  // a decorator or replacement wraps opens in the runtime page over web's own source viewer, which
  // is the composed preview's only scroller; otherwise the native preview stays.
  "file.preview": ["view.contribution", "view.decorator", "view.replacement"],
  // One runtime page per timeline or sidebar row would cost a web view per row.
  "timeline.message": [],
  "timeline.actions": [],
  "sidebar.thread": [],
  // Neither mobile client has a thread details panel to place views in.
  "thread.details": [],
  // A strip beside each native settings section under web's section id. A replacement that leaves
  // the section out hides it; see settingsSection.ts for where each client places each section.
  "settings.section": ["view.contribution", "view.decorator", "view.replacement"],
} as const satisfies { readonly [Surface in UiViewName]: ReadonlyArray<ViewKind> };

export const MOBILE_VIEW_HOSTED_KINDS: ReadonlyArray<PluginSurfaceKind> = Object.entries(
  MOBILE_VIEW_PLACEMENTS,
).flatMap(([surface, kinds]) => kinds.map((kind) => `${kind}:${surface}` as PluginSurfaceKind));

/** The file surfaces whose contributions a mobile client lists under a file and opens over it. */
export type FileViewSurface = "file.preview" | "file.preview.actions";

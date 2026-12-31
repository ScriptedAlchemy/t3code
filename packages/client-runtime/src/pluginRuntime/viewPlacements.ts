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
  // As web's workspace file view, which hosts contributions only. Decorators and replacements wrap
  // the built-in view, and the native code view scrolls itself, so no runtime page can hold it.
  "file.preview": ["view.contribution"],
  // One runtime page per timeline or sidebar row would cost a web view per row.
  "timeline.message": [],
  "timeline.actions": [],
  "sidebar.thread": [],
  // Neither mobile client has a thread details panel to place views in.
  "thread.details": [],
  // Neither mobile client renders settings sections under web's section ids.
  "settings.section": [],
} as const satisfies { readonly [Surface in UiViewName]: ReadonlyArray<ViewKind> };

export const MOBILE_VIEW_HOSTED_KINDS: ReadonlyArray<PluginSurfaceKind> = Object.entries(
  MOBILE_VIEW_PLACEMENTS,
).flatMap(([surface, kinds]) => kinds.map((kind) => `${kind}:${surface}` as PluginSurfaceKind));

/** The file surfaces whose contributions a mobile client lists under a file and opens over it. */
export type FileViewSurface = "file.preview" | "file.preview.actions";

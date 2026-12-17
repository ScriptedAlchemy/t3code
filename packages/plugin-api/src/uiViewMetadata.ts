import * as Schema from "effect/Schema";

export const UiViewName = Schema.Literals([
  "timeline.message",
  "timeline.actions",
  "sidebar.thread",
  "thread.details",
  "file.preview",
  "file.preview.actions",
  "thread.linked-items",
  "settings.section",
]);
export type UiViewName = typeof UiViewName.Type;

export const UiViewKind = Schema.Literals([
  "view.contribution",
  "view.decorator",
  "view.replacement",
]);
export type UiViewKind = typeof UiViewKind.Type;

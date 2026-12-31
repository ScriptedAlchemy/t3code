import { sheetIsCard } from "../layout/sheetPresentation";

/** The search sheets' route options. Search pushes as a card on Android, like the branch picker; a
 * formSheet there leaves the list's header peeking above it once the keyboard opens. */
export const SEARCH_SHEET_OPTIONS = { detent: 0.75, android: "card", itemStyle: "editor" } as const;

/**
 * How a search result opens its page on `os`. Over a sheet the page replaces it, so the page lands
 * in the workspace instead of above the sheet. After a card, as search is on Android, the page is
 * pushed, so Back returns to the results.
 */
export function searchResultOpening(
  os: string,
  sheet: { readonly android?: "sheet" | "card" | "fullScreen" } = SEARCH_SHEET_OPTIONS,
): "push" | "replace" {
  return sheetIsCard(os, sheet.android) ? "push" : "replace";
}

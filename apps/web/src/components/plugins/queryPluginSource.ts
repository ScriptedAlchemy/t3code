import type { PluginSearch, PluginSearchResult, PluginPageScope } from "@t3tools/plugin-api/ui";

const PAGE_SIZE = 10;
const MAX_PAGES = 3;

const validString = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;

/** Delivers each bounded page separately so a later failure leaves earlier matches visible. */
export async function queryPluginSource(
  search: PluginSearch,
  query: string,
  scope: PluginPageScope,
  signal: AbortSignal,
  onPage: (results: readonly PluginSearchResult[]) => void,
): Promise<void> {
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let index = 0; index < MAX_PAGES; index++) {
    signal.throwIfAborted();
    const page = await search({
      query,
      scope,
      limit: PAGE_SIZE,
      signal,
      ...(cursor && { cursor }),
    });
    signal.throwIfAborted();
    if (!page || !Array.isArray(page.results)) throw new Error("Invalid plugin search page.");
    const results: PluginSearchResult[] = [];
    for (const item of page.results.slice(0, PAGE_SIZE)) {
      if (
        !item ||
        !validString(item.id, 128) ||
        ids.has(item.id) ||
        !validString(item.title, 200) ||
        !validString(item.pageId, 512)
      )
        continue;
      ids.add(item.id);
      results.push({ id: item.id, title: item.title, pageId: item.pageId });
    }
    if (results.length > 0) onPage(results);
    cursor = page.nextCursor;
    if (!validString(cursor, 256) || cursors.has(cursor)) return;
    cursors.add(cursor);
  }
}

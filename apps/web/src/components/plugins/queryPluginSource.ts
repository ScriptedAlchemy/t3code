import type {
  PluginSearch,
  PluginSearchQuery,
  PluginSearchResult,
  PluginPageScope,
} from "@t3tools/plugin-api/ui";
import type { FeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeatureResult } from "@t3tools/plugin-api/feature-client";
import { readPluginPageResultKey } from "./pluginPageNavigation";

const PAGE_SIZE = 10;
const MAX_PAGES = 3;

const validString = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;

const queryUnavailable: PluginSearchQuery = async () => ({
  ok: false,
  code: "unavailable",
  retryable: false,
});

/** Delivers each bounded page separately so a later failure leaves earlier matches visible.
 * Resolves to the last page's empty message when no page had a usable result. */
export async function queryPluginSource(
  search: PluginSearch,
  query: string,
  scope: PluginPageScope,
  signal: AbortSignal,
  onPage: (results: readonly PluginSearchResult[]) => void,
  invoke: <Input, Output, Error>(
    operation: FeatureOperation<Input, Output, Error>,
    input: Input,
    signal: AbortSignal,
  ) => Promise<FeatureResult<Output, Error>> = queryUnavailable,
): Promise<string | undefined> {
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | undefined;
  let emptyMessage: string | undefined;
  for (let index = 0; index < MAX_PAGES; index++) {
    signal.throwIfAborted();
    const invocation = new AbortController();
    const invocationSignal = AbortSignal.any([signal, invocation.signal]);
    const page = await Promise.resolve()
      .then(() => {
        invocationSignal.throwIfAborted();
        return search({
          query,
          scope,
          limit: PAGE_SIZE,
          signal: invocationSignal,
          invoke: (operation, input) =>
            invocationSignal.aborted
              ? Promise.resolve({ ok: false, code: "cancelled", retryable: false })
              : invoke(operation, input, invocationSignal),
          ...(cursor && { cursor }),
        });
      })
      .finally(() => invocation.abort());
    signal.throwIfAborted();
    if (!page || !Array.isArray(page.results)) throw new Error("Invalid plugin search page.");
    const results: PluginSearchResult[] = [];
    for (const item of page.results.slice(0, PAGE_SIZE)) {
      if (!item || !validString(item.id, 128) || ids.has(item.id) || !validString(item.title, 200))
        continue;
      const candidate = item.destination;
      const resultKey = readPluginPageResultKey(candidate?.resultKey);
      const destination =
        candidate === undefined
          ? validString(item.pageId, 512)
            ? { pageId: item.pageId }
            : null
          : item.pageId === undefined && validString(candidate?.pageId, 512) && resultKey
            ? { destination: { pageId: candidate.pageId, resultKey } }
            : null;
      if (!destination) continue;
      ids.add(item.id);
      results.push({ id: item.id, title: item.title, ...destination });
    }
    if (results.length > 0) onPage(results);
    emptyMessage =
      ids.size === 0 && validString(page.emptyMessage, 200) ? page.emptyMessage : undefined;
    cursor = page.nextCursor;
    if (!validString(cursor, 4096) || cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  return emptyMessage;
}

// pluginSearch.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** Whether `<pluginId>/<localId>` names a contribution of exactly this plugin. Local IDs have no
 * slash, so a plugin whose ID extends another's never passes as it. */
export function ownedBy(id: string, pluginId: string): boolean {
  return id.startsWith(`${pluginId}/`) && !id.slice(pluginId.length + 1).includes("/");
}

/** Results count only for the last query the host sent; any other query's are stale. */
export function acceptsSearchResults(sentSeq: number, resultSeq: number): boolean {
  return resultSeq === sentSeq;
}

/** The admitted plugin whose source posted results, or undefined when no admitted plugin owns it. */
export function searchResultsOwner(
  admitted: ReadonlyArray<{ readonly pluginId: string }>,
  sourceId: string,
): string | undefined {
  return admitted.find(({ pluginId }) => ownedBy(sourceId, pluginId))?.pluginId;
}

/** The results that open a page of the plugin whose source found them. */
export function ownPages<Result extends { readonly pageId: string }>(
  results: ReadonlyArray<Result>,
  pluginId: string,
): ReadonlyArray<Result> {
  return results.filter(({ pageId }) => ownedBy(pageId, pluginId));
}

/** A new query first cancels the one before it, so the older query's reads end at the host. */
export function startQuery<Query>(previous: Query | null, cancel: (previous: Query) => void): void {
  if (previous !== null) cancel(previous);
}

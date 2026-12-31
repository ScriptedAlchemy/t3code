const MAX_PAGE = 32;

// worktreePage.tla.ts model-checks this function, so this file must import nothing at runtime.
/** Where the page from `offset` ends. `nextOffset` is null once every row has been listed. */
export function worktreePage(total: number, offset = 0, limit = MAX_PAGE) {
  const end = Math.min(total, offset + Math.min(limit, MAX_PAGE));
  return { end, nextOffset: end < total ? end : null };
}

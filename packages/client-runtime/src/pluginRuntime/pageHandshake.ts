// pageHandshake.tla.ts model-checks these functions, so this file imports nothing at runtime.
// Each page load must mount or fail in bounded time: an older server's page never speaks, and an
// older page may say `ready`, ignore its mount and keep posting sizes.

/** How long a page load may take to mount or fail, from its start or from a reload's `ready`. */
export const PLUGIN_RUNTIME_READY_DEADLINE_MS = 30_000;

/**
 * Where one page load stands. `waiting`: not yet mounted or failed, and its deadline runs.
 * `settled`: mounted or failed. `timedOut`: the deadline passed first, so the load has failed and
 * nothing it posts counts until the view starts another load.
 */
export type PageLoad = "waiting" | "settled" | "timedOut";

/** Whether the host still acts on what this page load posts. */
export function pageMessageCounts(load: PageLoad): boolean {
  return load !== "timedOut";
}

/**
 * The load after a counted page message. Only `mounted` and `failed` end the wait; `ready`, sizes,
 * requests and other traffic do not. A `ready` after the load settled is a reload, which waits again.
 */
export function nextPageLoad(load: PageLoad, tag: string): PageLoad {
  if (tag === "mounted" || tag === "failed") return "settled";
  if (tag === "ready" && load === "settled") return "waiting";
  return load;
}

/** Whether the deadline, when it passes, fails this load. */
export function pageLoadTimesOut(load: PageLoad): boolean {
  return load === "waiting";
}

/**
 * What a page posts for a host message it cannot read, by the message's `_tag`. A mount it cannot
 * read comes from a client of another version and fails the load; anything else is ignored.
 */
export function unreadableMessageReply(
  tag: unknown,
): { readonly _tag: "failed"; readonly reason: "incompatible" } | null {
  return tag === "mount" ? { _tag: "failed", reason: "incompatible" } : null;
}

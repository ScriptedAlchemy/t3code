import * as Schema from "effect/Schema";

import type { PluginRuntimeHandlers } from "./host.ts";
import {
  NavigationPageMount,
  type NavigationPageScope,
  type PluginRuntimeParams,
} from "./protocol.ts";

const decodeMount = Schema.decodeUnknownSync(NavigationPageMount, { onExcessProperty: "error" });

/**
 * One navigation page on a mobile client: its plugin, its page and the scope it opens in. The same
 * target is a stack route, a deep link and a web `/extensions/<pluginId>/<localId>` location.
 */
export interface NavigationPageTarget {
  readonly pluginId: string;
  readonly pageId: string;
  readonly scope: NavigationPageScope;
  readonly resultKey?: string;
}

/** Splits `<pluginId>/<localId>`. Plugin IDs hold slashes; local IDs never do. */
export function navigationPageId(contributionId: string) {
  const split = contributionId.lastIndexOf("/");
  if (split <= 0 || split === contributionId.length - 1) return null;
  return { pluginId: contributionId.slice(0, split), pageId: contributionId.slice(split + 1) };
}

/**
 * Reads a route's or link's raw fields. Null unless every ID is valid and the page has an
 * environment, which a runtime page needs to reach its server. A project or result key without its
 * owner is dropped, as the web route drops it.
 */
export function navigationPageTarget(raw: {
  readonly pluginId?: unknown;
  readonly pageId?: unknown;
  readonly environmentId?: unknown;
  readonly projectId?: unknown;
  readonly threadId?: unknown;
  readonly resultKey?: unknown;
}): NavigationPageTarget | null {
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
  const pluginId = text(raw.pluginId);
  const pageId = text(raw.pageId);
  const environmentId = text(raw.environmentId);
  if (!pluginId || !pageId || pageId.includes("/") || !environmentId) return null;
  const projectId = text(raw.projectId);
  const threadId = text(raw.threadId);
  const resultKey = projectId ? text(raw.resultKey) : undefined;
  const mount = navigationPageMount({
    contributionId: `${pluginId}/${pageId}`,
    scope: {
      environmentId,
      ...(projectId ? { projectId } : {}),
      ...(threadId ? { threadId } : {}),
    },
    ...(resultKey ? { resultKey } : {}),
  });
  if (!mount) return null;
  return {
    pluginId,
    pageId,
    scope: mount.scope,
    ...(mount.resultKey ? { resultKey: mount.resultKey } : {}),
  };
}

/** What a client mounts for a page. Null when a field would not pass the bridge. */
export function navigationPageMount(input: {
  readonly contributionId: string;
  readonly scope: NavigationPageScope;
  readonly resultKey?: string;
}): NavigationPageMount | null {
  try {
    return decodeMount({ surface: "navigation.page", ...input });
  } catch {
    return null;
  }
}

/** The route params a stack screen stores: flat strings, so they survive state restoration. */
export function navigationPageRouteParams(target: NavigationPageTarget) {
  return {
    pluginId: target.pluginId,
    pageId: target.pageId,
    environmentId: target.scope.environmentId,
    ...(target.scope.projectId ? { projectId: target.scope.projectId } : {}),
    ...(target.scope.threadId ? { threadId: target.scope.threadId } : {}),
    ...(target.resultKey ? { resultKey: target.resultKey } : {}),
  };
}

/** The deep link that reopens `target`, in the native page path format (`nativePagePath`). */
export function navigationPagePath(target: NavigationPageTarget): string {
  const { pluginId, pageId, ...query } = navigationPageRouteParams(target);
  const search = new URLSearchParams(query);
  return `/extensions/${encodeURIComponent(pluginId)}/${encodeURIComponent(pageId)}?${search}`;
}

/**
 * The bridge for a mounted page. `open` pushes the sibling page onto the client's own stack, so
 * Back returns to this page; it resolves false when the client does not serve that page.
 */
export function navigationPageHandlers(input: {
  readonly mount: NavigationPageMount;
  readonly open: (target: NavigationPageTarget) => boolean | Promise<boolean>;
  /**
   * Whether this page is the screen shown. A page still answering while Back removes it, or while
   * a screen it opened covers it, must not push another: Back would seem to go forward.
   */
  readonly isShown?: () => boolean;
}): PluginRuntimeHandlers {
  return {
    "page.open": async ({ pageId }: PluginRuntimeParams<"page.open">, signal) => {
      if (signal.aborted) return false;
      const id = navigationPageId(pageId);
      if (!id || input.isShown?.() === false) return false;
      // A sibling opens in the same scope. A result key belongs to the page it was found for.
      return (await input.open({ ...id, scope: input.mount.scope })) === true;
    },
  };
}

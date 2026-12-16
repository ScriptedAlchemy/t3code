/**
 * A deployment that cannot rebuild the web bundle opts in by adding
 * `<link rel="t3-ui-plugins" href="/t3-ui-plugins.json">` to its `index.html`. The linked document
 * holds the same UI plugin selection the build would otherwise bake in. Without the link nothing is
 * requested, so the default deployment never fetches a descriptor.
 */
const UI_PLUGIN_SELECTION_REL = "t3-ui-plugins";
const FEATURE_REGISTRY_PATH = "/api/plugin-registry/web.json";

// Electron serves the desktop app from a custom scheme whose origin is opaque ("null"), so origin
// comparison cannot separate `t3code://app` from `t3code://other`; protocol and host can.
const DESCRIPTOR_PROTOCOLS = new Set(["http:", "https:", "t3code:", "t3code-dev:"]);

/**
 * The descriptor selects executable code, so it must come from the application's own origin. The
 * page must be served over a protocol the descriptor may use; anything else (file:, data:, blob:)
 * has an opaque origin that would make every such URL look equal.
 */
export function resolveRuntimeUiPluginSelection(href: string, pageHref: string): string {
  const page = new URL(pageHref);
  const url = new URL(href, pageHref);
  if (
    !DESCRIPTOR_PROTOCOLS.has(page.protocol) ||
    url.protocol !== page.protocol ||
    url.host !== page.host
  ) {
    throw new Error(
      `The ${UI_PLUGIN_SELECTION_REL} descriptor must be served from the application's origin.`,
    );
  }
  if (url.username || url.password) {
    throw new Error(`The ${UI_PLUGIN_SELECTION_REL} descriptor URL cannot contain credentials.`);
  }
  return url.href;
}

/**
 * Returns the descriptor document without interpreting it: the caller hands it to the same
 * selection merge a baked UI selection goes through, which validates it exactly once.
 */
export async function loadRuntimeUiPluginSelection(
  href: string,
  pageHref: string,
  fetcher: (input: string, init: RequestInit) => Promise<Response> = (input, init) =>
    fetch(input, init),
): Promise<unknown> {
  const url = resolveRuntimeUiPluginSelection(href, pageHref);
  // A same-origin URL that redirects elsewhere must fail rather than follow the redirect.
  const response = await fetcher(url, { redirect: "error" });
  if (!response.ok) {
    throw new Error(
      `The ${UI_PLUGIN_SELECTION_REL} descriptor at ${url} could not be loaded (${response.status}).`,
    );
  }
  return response.json();
}

export async function loadRuntimeFeatureRegistry(href: string, pageHref: string): Promise<unknown> {
  try {
    const url = resolveRuntimeUiPluginSelection(href, pageHref);
    if (url !== new URL(FEATURE_REGISTRY_PATH, pageHref).href) return undefined;
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (response.ok) return await response.json();
  } catch {
    // Registry availability must never prevent the host or its baked plugins from starting.
  }
  return undefined;
}

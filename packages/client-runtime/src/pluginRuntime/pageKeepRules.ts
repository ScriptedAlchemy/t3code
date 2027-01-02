// A TLA-ts model checks these functions, so this file imports nothing at runtime.
// A phone loses its connection often: in a lift, or each time the app leaves the screen. A page the
// reader is using must not reload for that, or they lose what they had selected in it.

export type RuntimePageStatus = "loading" | "mounted" | "failed";

/** What a client's runtime view knows when it decides whether to show its page. */
export interface RuntimePageView {
  /** The page's address on the environment's connection, or null while there is none. */
  readonly connected: string | null;
  /** The address the page was last shown at while the environment was connected. */
  readonly last: string | null;
  readonly status: RuntimePageStatus;
  /**
   * A page the reader looks at on its own. A strip, overlay or headless page beside native views
   * leaves with its connection instead, so the native view shows as it is and a waiting command
   * learns that no answer will come.
   */
  readonly standalone: boolean;
}

/**
 * The address the view shows its page at, or null when it shows none. A mounted page outlives its
 * connection, so a reconnect at the same address finds the page as the reader left it. A page
 * still loading has nothing to keep and loads again once the environment is back.
 */
export function runtimePageAddress(view: RuntimePageView): string | null {
  if (view.connected !== null) return view.connected;
  return view.standalone && view.status === "mounted" ? view.last : null;
}

/**
 * The status the view records for what the host or the web view reports. A failure while the
 * environment is away says nothing about the plugin: the page is let go and loads again on
 * reconnect, where a real failure then shows.
 */
export function runtimePageStatus(next: RuntimePageStatus, connected: boolean): RuntimePageStatus {
  return next === "failed" && !connected ? "loading" : next;
}

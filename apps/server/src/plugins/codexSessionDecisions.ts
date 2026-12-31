// tla/codex-session-plugins.tla.ts model-checks these functions, so this file imports nothing at
// runtime.

/** While Peekaboo controls the Mac, the session's plugins are not called. */
export function callsSessionPlugins(peekaboo: boolean): boolean {
  return !peekaboo;
}

/** A plugin's request reaches Codex only while the call it was passed to is open. */
export function duringCall<A>(open: boolean, send: () => A, refuse: () => A): A {
  return open ? send() : refuse();
}

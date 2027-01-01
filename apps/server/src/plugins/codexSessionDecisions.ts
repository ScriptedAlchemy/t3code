// tla/codex-session-plugins.tla.ts model-checks these functions, so this file imports nothing at
// runtime.

/** While a native input plugin controls the Mac, the session's plugins are not called. */
export function callsSessionPlugins(nativeInput: boolean): boolean {
  return !nativeInput;
}

/** A plugin's request reaches Codex only while the call it was passed to is open. */
export function duringCall<A>(open: boolean, send: () => A, refuse: () => A): A {
  return open ? send() : refuse();
}

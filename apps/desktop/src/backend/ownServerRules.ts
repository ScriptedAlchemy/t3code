// DesktopOwnServer.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** A server takes the lock before it records itself, so a missing record is not an answer yet. */
export function afterOwnerLook<Owner>(owner: Owner | undefined): Owner | "look-again" | undefined {
  return owner ?? "look-again";
}

/**
 * Starts the look for a home's owner off the caller's path: the caller holds the backend's lock,
 * and quitting needs it before the owner is ready.
 */
export const startOwnerLook = <Look>(look: Look, inBackground: (look: Look) => Look): Look =>
  inBackground(look);

/** What an exit means for readiness, before the process's output has closed. */
export const afterExit = <State extends { readonly ready: boolean }>(state: State): State => ({
  ...state,
  ready: false,
});

/** What a wait for a ready backend answers in this state, or undefined while it keeps waiting. */
export function readyWaitAnswer(state: {
  readonly ready: boolean;
  readonly desiredRunning: boolean;
}): boolean | undefined {
  return state.ready || !state.desiredRunning ? state.ready : undefined;
}

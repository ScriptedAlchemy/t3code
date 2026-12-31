// tla/plugin-restart.tla.ts model-checks these functions, so this file imports nothing at runtime.

/**
 * The selection the desktop app read at launch wins over the one saved by now, so a server that
 * comes back matches the app's window.
 */
export const hasLaunchPin = <Pin>(pin: Pin | undefined): pin is Pin => pin !== undefined;

/**
 * Of the plugins the desktop window does not run, those not waiting for permission anymore. They
 * stay left out until the app relaunches.
 */
export const allowedButStillHeld = (
  heldBefore: ReadonlyArray<string>,
  waiting: ReadonlySet<string>,
): ReadonlySet<string> => new Set(heldBefore.filter((pluginId) => !waiting.has(pluginId)));

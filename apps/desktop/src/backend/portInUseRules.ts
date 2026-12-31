// DesktopBackendPort.tla.ts model-checks these functions, so this file imports nothing at runtime.

/**
 * What to do when the backend's port is taken. A configured port is the user's choice, and after
 * too many moves the user is told.
 */
export function planPortInUse(
  configured: boolean,
  moves: number,
  maxMoves: number,
): "configured" | "out-of-ports" | "move" {
  if (configured) return "configured";
  if (moves >= maxMoves) return "out-of-ports";
  return "move";
}

/** Two apps that find they share a port both leave it, so they must not try the same one next. */
export const portSearchStart = (port: number, bindHost: string): number =>
  port + (bindHost === "127.0.0.1" ? 1 : 2);

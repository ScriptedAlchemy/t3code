// DesktopBackendPort.tla.ts model-checks these functions, so this file imports nothing at runtime.

/**
 * How a server claims its port before binding it. A policy without remote clients forbids
 * listening on 0.0.0.0 at all, so such a server only looks at the port.
 */
export function claimPort(
  remoteClientsAllowed: boolean,
  desktop: boolean,
): "hold-other-address" | "refuse-if-answered" | "bind" {
  if (remoteClientsAllowed) return "hold-other-address";
  return desktop ? "refuse-if-answered" : "bind";
}

/** The address to hold beside the one the server binds, if any. */
export function otherAddressFor(
  loopback: boolean,
  desktop: boolean,
): "0.0.0.0" | "127.0.0.1" | undefined {
  if (!desktop && loopback) return undefined;
  return loopback ? "0.0.0.0" : "127.0.0.1";
}

/** Whether the held address stays held once the server listens. */
export const keepsOtherAddress = (other: string): boolean => other === "127.0.0.1";

/** The desktop app can move its server to another port, so it is told that this one is busy. */
export const reportsBusyPort = (desktop: boolean | undefined): boolean => desktop === true;

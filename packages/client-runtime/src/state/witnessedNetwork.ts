import type { NetworkStatus } from "../connection/model.ts";

/**
 * The device's own report is often wrong (on a phone it flips while a VPN renegotiates), and a
 * connection its supervisor has checked since is the better witness: while one is connected the
 * report does not count as offline.
 */
export function witnessedNetworkStatus(
  reported: NetworkStatus,
  hasConnectedEnvironment: boolean,
): NetworkStatus {
  return reported === "offline" && hasConnectedEnvironment ? "unknown" : reported;
}

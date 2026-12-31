// apps/desktop/src/backend/DesktopSharedHomeToken.tla.ts model-checks this function, so this file
// imports nothing at runtime.

/** What a server signs to prove it holds a session's key. */
export function lanDiscoveryProofMessage(
  nonce: string,
  environmentId: string,
  address: string,
  port: number,
): string {
  return JSON.stringify(["t3code-lan-proof-v1", nonce, environmentId, address, port]);
}

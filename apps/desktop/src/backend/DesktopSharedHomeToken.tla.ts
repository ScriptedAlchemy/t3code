// Run: npx tla@0.0.22 <this file> -noTE
// Production: the shared-home pass (bearerTokenRules.ts) and the message a proof signs
// (lanDiscoveryMessage.ts). Modeled: who holds each port, that only the owner signs, and time.
// followHomeOwner is left out.
import { lanDiscoveryProofMessage } from "../../../../packages/contracts/src/lanDiscoveryMessage.ts";
import {
  hasSharedHomePass,
  serverKey,
  sharedHomePassAfter,
  type SharedHomePass,
} from "./bearerTokenRules.ts";

// A shared home: nothing tells the second app that the owner's server stopped.
let ownerAt: 0 | 1 | 2 = 1;
let strangerAtOwner = false; // on port 1; it can relay a challenge to the owner on port 2
let passed: SharedHomePass = { server: "", until: 0 };
let passAge: 0 | 1 = 0; // 1: older than the pass lasts
let sharedLeaked = false;

export function ownerStops() {
  ownerAt = 0;
}
export function ownerRestarts() {
  if (ownerAt === 0) ownerAt = strangerAtOwner ? 2 : 1;
}
// The accepted gap: a pass can outlive the owner by up to a second, so this takes longer than that.
export function strangerAtTheOwnersPort() {
  if (ownerAt === 1) return;
  strangerAtOwner = true;
  passAge = 1;
}
export function time() {
  passAge = 1;
}
// getBearerToken for an attached home: the pass or a new challenge, then the token to port 1.
export function useSharedHome() {
  const server = serverKey(1, 1);
  const now = passAge === 0 ? 0 : passed.until;
  if (!hasSharedHomePass(passed, server, now)) {
    // The owner signs with the port it listens on, wherever the challenge came from.
    const signed =
      ownerAt !== 0 &&
      lanDiscoveryProofMessage("nonce", "home", "127.0.0.1", ownerAt) ===
        lanDiscoveryProofMessage("nonce", "home", "127.0.0.1", 1);
    const pass = sharedHomePassAfter(signed, server, 0);
    if (pass === undefined) return;
    passed = pass;
    passAge = 0;
  }
  if (strangerAtOwner) sharedLeaked = true;
}

export const sharedTokenReachesOnlyTheOwner = () => !sharedLeaked;

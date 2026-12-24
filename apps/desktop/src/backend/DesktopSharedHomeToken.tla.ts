// Run: npx tla@0.0.22 <this file> -noTE. Turning off any rule set to `true` must break a property.
const CHALLENGES: boolean = true;
const PASS_ENDS: boolean = true;
const ANSWER_NAMES_PORT: boolean = true;

// A shared home: nothing tells the second app that the owner's server stopped.
let ownerAt: 0 | 1 | 2 = 1;
let strangerAtOwner = false; // on port 1; it can relay a challenge to the owner on port 2
let passed = false;
let passAge: 0 | 1 = 0; // 1: older than SHARED_HOME_PASS_MS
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
// getBearerToken for an attached home: signedToken in DesktopHomeOwner.ts, then the token to port 1.
export function useSharedHome() {
  const remembered = passed && (!PASS_ENDS || passAge === 0);
  const answered = ownerAt === 1 || (!ANSWER_NAMES_PORT && strangerAtOwner && ownerAt === 2);
  if (!remembered) {
    if (CHALLENGES && !answered) return;
    passed = true;
    passAge = 0;
  }
  if (strangerAtOwner) sharedLeaked = true;
}

export const sharedTokenReachesOnlyTheOwner = () => !sharedLeaked;

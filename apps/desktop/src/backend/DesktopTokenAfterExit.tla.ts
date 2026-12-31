// Run: npx tla@0.0.22 <this file> -noTE
// A stranger may hold any token sent before a server's exit: a browser repeats a waiting request by
// itself, and a shared home's pass can outlive the server. That token must be worthless afterwards.

// Production: token reuse (bearerTokenRules.ts) and session revocation (desktopSessionRules.ts).
// Modeled: server processes, the session store and the stranger. server.ts revokes in a Layer.tap of
// the auth layer, so before any request can be answered.
import {
  endsAtServerStart,
  replacesEarlierSessions,
} from "../../../server/src/auth/desktopSessionRules.ts";
import { canReuseOwnToken, serverKey, tokenAfterLogin } from "./bearerTokenRules.ts";

type Run = 1 | 2 | 3; // a server process on this home; a token carries the number of its server
let run: Run = 1;
let up = true;
let revokesAtStart = true; // false: the owner of a shared home is an older T3 Code
// A token of the third, last server cannot leak to a later one, so it is not followed.
let works1 = false;
let works2 = false;
let phoneWorks = true; // a paired device's session

let cached: 0 | Run = 0; // the desktop app's token
let loggingIn = false;
let handedOut: 0 | Run = 0;
let held1 = false;
let held2 = false;
let handedOutDead = false;
let oldStillWorked = false;

const SHARED_HOME_SUBJECT = "desktop-shared-home";
const revokeAll = () => {
  works1 = false;
  works2 = false;
};
const endsAtStart = (subject: string) =>
  endsAtServerStart({ method: "bearer-access-token", subject }, SHARED_HOME_SUBJECT);
const serverOf = (of: Run) => serverKey(of, 1);
const sessionOf = (of: Run) => ({ token: `${of}`, server: serverOf(of), refreshAtMs: 1 });

export function exit() {
  up = false;
}
// revokeDesktopSessions, before the server answers any request.
export function start(older: boolean) {
  if (up || run === 3) return;
  run = (run + 1) as Run;
  up = true;
  revokesAtStart = !older;
  if (older) return;
  // A token may be of the app's own server or of a shared home.
  if (endsAtStart("desktop-bootstrap") && endsAtStart(SHARED_HOME_SUBJECT)) {
    revokeAll();
  }
  if (endsAtStart("one-time-token")) phoneWorks = false;
}
// readOwnToken's login.
export function logIn() {
  if (!up || loggingIn) return;
  if (cached !== 0 && canReuseOwnToken(sessionOf(cached), serverOf(run), 0)) return;
  if (replacesEarlierSessions("desktop-bootstrap")) revokeAll();
  if (run === 1) works1 = true;
  if (run === 2) works2 = true;
  cached = run;
  loggingIn = true;
}
// getBearerToken. A server can be replaced while it answers the login.
export function handOut() {
  if (!up || cached === 0) return;
  const session = sessionOf(cached);
  const usable = loggingIn
    ? tokenAfterLogin(session, serverOf(run)) !== undefined
    : canReuseOwnToken(session, serverOf(run), 0);
  loggingIn = false;
  if (!usable) return;
  handedOut = cached;
  if (cached !== run && revokesAtStart) handedOutDead = true;
  if ((held1 && works1 && run !== 1) || (held2 && works2 && run !== 2)) oldStillWorked = true;
}
// The page's token reaches another program on the port while the server is down.
export function leak() {
  if (up) return;
  if (handedOut === 1) held1 = true;
  if (handedOut === 2) held2 = true;
}

export const leakedTokenFailsOnTheNextServer = () =>
  !(up && revokesAtStart && ((held1 && works1 && run !== 1) || (held2 && works2 && run !== 2)));
export const leakedTokenFailsOnceTheAppIsBack = () => !oldStillWorked;
export const pagesGetATokenTheServerAccepts = () => !handedOutDead;
export const pairedDevicesStaySignedIn = () => phoneWorks;

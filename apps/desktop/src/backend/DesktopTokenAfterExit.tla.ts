// Run: npx tla@0.0.22 <this file> -noTE. Turning off any rule set to `true` must break a property.
// A stranger may hold any token sent before a server's exit: a browser repeats a waiting request by
// itself, and a shared home's pass can outlive the server. That token must be worthless afterwards.
const REVOKES_AT_START: boolean = true;
const SPARES_OTHER_SESSIONS: boolean = true;
const TOKEN_PER_PROCESS: boolean = true;
const RECHECKS_AFTER_LOGIN: boolean = true;
const REVOKES_THE_OLD_SESSION: boolean = true;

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

const revokeAll = () => {
  works1 = false;
  works2 = false;
};

export function exit() {
  up = false;
}
// revokeDesktopSessions in the server's EnvironmentAuth.ts, before it answers any request.
export function start(older: boolean) {
  if (up || run === 3) return;
  run = (run + 1) as Run;
  up = true;
  revokesAtStart = !older;
  if (older) return;
  if (REVOKES_AT_START) revokeAll();
  if (!SPARES_OTHER_SESSIONS) phoneWorks = false;
}
// The login in DesktopLocalEnvironmentAuth.ts, or logInToHomeOwner in DesktopBackendPool.ts.
export function logIn() {
  if (!up || loggingIn || cached === run || (!TOKEN_PER_PROCESS && cached !== 0)) return;
  if (REVOKES_THE_OLD_SESSION) revokeAll();
  if (run === 1) works1 = true;
  if (run === 2) works2 = true;
  cached = run;
  loggingIn = true;
}
// getBearerToken. A server can be replaced while it answers the login.
export function handOut() {
  if (!up || cached === 0) return;
  if (cached !== run && TOKEN_PER_PROCESS && (RECHECKS_AFTER_LOGIN || !loggingIn)) {
    loggingIn = false;
    return;
  }
  loggingIn = false;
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

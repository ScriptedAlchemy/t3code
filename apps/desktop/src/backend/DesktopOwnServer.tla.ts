// Run: npx tla@0.0.22 <this file> -noTE. It has too many states for the checker that reads tla/.
// Turning off any rule set to `true` must break a property.
// Which server an app may talk to: the owner of a shared T3 home, and its own after an outage.

type Owner = "none" | "starting" | "published";
type Second = "starting" | "looking" | "connected" | "told" | "quit";
const LOOKS_AGAIN: boolean = true;
const LOOKS_IN_BACKGROUND: boolean = true;
const TICKS = 3; // the owner publishes within this many looks, or never

const TOKEN_WAITS: boolean = true;
const ADDRESS_REREAD: boolean = true;

let owner: Owner = "none";
let willPublish = true;
let second: Second = "starting";
let looks: 0 | 1 | 2 | 3 = 0;
let toldTooEarly = false;
let twoServers = false;
let quitWaited = false;

// acquireServerOwnership in the server.
export function lock(healthy: boolean) {
  if (owner === "none") {
    owner = "starting";
    willPublish = healthy;
  }
}
// The owner's server is ready and writes server-runtime.json.
export function publish() {
  if (owner === "starting" && willPublish) owner = "published";
}
// The other server exits with SERVER_EXIT_CODE_STATE_DIR_OWNED.
export function refused() {
  if (second !== "starting" || owner === "none") return;
  second = "looking";
}
// awaitLiveHomeOwner: every 250 ms for 20 s, then the user reads that the home is unavailable.
export function look() {
  if (second !== "looking") return;
  if (owner === "published") {
    second = "connected";
    return;
  }
  if (LOOKS_AGAIN && looks < TICKS) {
    looks = (looks + 1) as 1 | 2 | 3;
    return;
  }
  second = "told";
  if (looks < TICKS && willPublish) toldTooEarly = true;
}
// The user quits the second app, which needs its backend's lock.
export function quit() {
  if (second === "looking" && !LOOKS_IN_BACKGROUND) quitWaited = true;
  if (second === "connected" && owner !== "published") twoServers = true;
  second = "quit";
}

let up = true;
let port: 1 | 2 = 1;
let strangerOnOne = false;
let asked: 0 | 1 | 2 = 0;
let leaked = false;

export function die() {
  up = false;
}
// Another app's server takes the port while the own server is down.
export function stranger() {
  if (!up && port === 1) strangerOnOne = true;
}
export function restart() {
  if (up) return;
  if (strangerOnOne) port = 2;
  up = true;
}
// A page, reloaded or left open, wants to send its token to the address it knows.
export function ask() {
  if (asked === 0) asked = port;
}
// getBearerToken in DesktopLocalEnvironmentAuth.ts, then atCurrentPrimaryAddress in the web app.
export function send() {
  if (asked === 0 || (TOKEN_WAITS && !up)) return;
  const to = ADDRESS_REREAD ? port : asked;
  if (to === 1 && strangerOnOne) leaked = true;
  asked = 0;
}

export const tokenReachesOnlyItsOwnServer = () => !leaked;
export const waitsForAnOwnerThatIsStarting = () => !toldTooEarly;
export const connectsOnlyToAPublishedOwner = () =>
  !(second === "connected" && owner !== "published") && !twoServers;
export const quittingNeverWaits = () => !quitWaited;

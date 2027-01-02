// Which server an app may talk to: a shared home's owner, and its own after an outage.
// Production: ownServerRules.ts, keepsRequestAddress.ts (web) and primaryServer.ts
// (client-runtime). Modeled: the lock, publishing, other programs and the order of events.

import {
  primaryAddress,
  isSameLocalServer,
} from "../../../../packages/client-runtime/src/connection/primaryServer.ts";
import { keepsRequestAddress } from "../../../web/src/environments/primary/keepsRequestAddress.ts";
import { afterExit, afterOwnerLook, readyWaitAnswer, startOwnerLook } from "./ownServerRules.ts";

type Owner = "none" | "starting" | "published";
type Second = "starting" | "looking" | "connected" | "told" | "quit";
const TICKS = 3; // the owner publishes within this many looks, or never

let owner: Owner = "none";
let willPublish = true;
let second: Second = "starting";
let looks: 0 | 1 | 2 | 3 = 0;
let toldTooEarly = false;
let twoServers = false;
let quitWaited = false;
let quitBlocked = false;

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
  quitBlocked =
    startOwnerLook<"holds-the-lock" | "background">("holds-the-lock", () => "background") ===
    "holds-the-lock";
}
// While the lock is held, awaitLiveHomeOwner polls until the owner publishes or startup times out.
export function look() {
  if (second !== "looking") return;
  const next = afterOwnerLook(owner === "published" ? "recorded" : undefined);
  if (next === "recorded") {
    second = "connected";
    return;
  }
  if (next === "look-again" && looks < TICKS) {
    looks = (looks + 1) as 1 | 2 | 3;
    return;
  }
  second = "told";
  if (looks < TICKS && willPublish) toldTooEarly = true;
}
// The user quits the second app, which needs its backend's lock.
export function quit() {
  if (second === "looking" && quitBlocked) quitWaited = true;
  if (second === "connected" && owner !== "published") twoServers = true;
  second = "quit";
}

let up = true;
let believedReady = true; // what the desktop app tells a page that asks for the token
let port: 1 | 2 = 1;
let strangerOnOne = false; // it copies the public environment id
let asked: 0 | 1 | 2 = 0;
let known: 1 | 2 = 1; // the address in the page's saved connection
let connecting: 0 | 1 | 2 = 0;
let leaked = false;
let triedOldAddress = false;

// Whether a wait for this app's ready backend is over, so that a token may be read.
const serverReady = () => readyWaitAnswer({ ready: believedReady, desiredRunning: true }) === true;

const receives = (to: 1 | 2) => {
  if (to === 1 && strangerOnOne) leaked = true;
};

// Assumes the exit event arrives before another server can bind the port.
export function die() {
  if (!up) return;
  up = false;
  believedReady = afterExit({ ready: believedReady }).ready;
}
// A leftover child process closes the output, seconds after the exit.
export function outputCloses() {
  if (!up) believedReady = false;
}
// Another app's server takes the port while the own server is down.
export function stranger() {
  if (!up && port === 1) strangerOnOne = true;
}
export function restart() {
  if (up || believedReady) return;
  if (strangerOnOne) port = 2;
  up = true;
  believedReady = true;
}
// A page, reloaded or left open, wants to send its token to the address it knows.
export function ask() {
  if (asked === 0) asked = port;
}
// getBearerToken in DesktopLocalEnvironmentAuth.ts, then atCurrentPrimaryAddress in the web app.
export function send() {
  if (asked === 0 || !serverReady()) return;
  // Origin 0 is the page's own, which the desktop app never serves the API from.
  receives(keepsRequestAddress<0 | 1 | 2>(asked, port, () => 0) ? asked : port);
  asked = 0;
}
// The page's poll in connection/platform.ts saves the current address.
export function save() {
  if (believedReady) known = port;
}
// makePrimaryBroker in connection/resolver.ts: the token, then the address, then who answers there.
export function reconnect() {
  if (connecting !== 0 || !serverReady()) return;
  connecting = primaryAddress(port, known);
  if (connecting !== port) triedOldAddress = true;
}
// authorizeBearer in authorization/service.ts, once the environment id matched.
export function authorize() {
  // Confirming reads the token again, which waits for a ready server.
  if (connecting === 0 || !serverReady()) return;
  // The token is the same here: the address is what a stranger changes.
  const current = { httpBaseUrl: port, token: "token" };
  if (isSameLocalServer(current, { httpBaseUrl: connecting, token: "token" })) receives(connecting);
  connecting = 0;
}

export const reconnectsStartAtTheCurrentAddress = () => !triedOldAddress;
export const tokenReachesOnlyItsOwnServer = () => !leaked;
export const waitsForAnOwnerThatIsStarting = () => !toldTooEarly;
export const connectsOnlyToAPublishedOwner = () =>
  !(second === "connected" && owner !== "published") && !twoServers;
export const quittingNeverWaits = () => !quitWaited;

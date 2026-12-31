// Two apps with separate homes, where 127.0.0.1 and 0.0.0.0 can share a port; a is local-only.
// Production: claiming and reporting a port (server's desktopPortDecisions.ts) and what the desktop
// does next (portInUseRules.ts). Modeled: listeners, the free-port scan, the policy and crashes.

import {
  claimPort,
  keepsOtherAddress,
  otherAddressFor,
  reportsBusyPort,
} from "../../../server/src/desktopPortDecisions.ts";
import { planPortInUse, portSearchStart } from "./portInUseRules.ts";

type App = "a" | "b";
type Port = 1 | 2 | 3 | 4 | 5;
type State =
  | "off"
  | "chosen"
  | "held"
  | "failing"
  | "bound"
  | "open"
  | "ready"
  | "refused"
  | "told";
const LIMIT = 2; // the code allows 5; two is enough for two apps

let state: { a: State; b: State } = { a: "off", b: "off" };
let port: { a: Port; b: Port } = { a: 1, b: 1 };
let moves: { a: 0 | 1 | 2; b: 0 | 1 | 2 } = { a: 0, b: 0 };
let configured: { a: boolean; b: boolean } = { a: false, b: false };
let bIsNetwork = false;
let policy = false;
let listenedWide = false;
let set = false;
let answeredByOther = false;
let strangerAnswers = false; // a program that is not T3 Code took 127.0.0.1 on a ready server's port
let changedConfigured = false;
let stuck = false;
let toldWithFreePorts = false;
let crashed = false;

const other = (id: App): App => (id === "a" ? "b" : "a");
const serves = (id: App) => state[id] === "bound" || state[id] === "open" || state[id] === "ready";
const local = (id: App) => id === "a" || !bIsNetwork;
// The address an app holds beside the one it binds, while it claims and binds its port.
const otherAddress = (id: App) =>
  claimPort(!policy, true) === "hold-other-address" ? otherAddressFor(local(id), true) : undefined;
const localOther = (id: App) => otherAddress(id) === "127.0.0.1";
const keepsHeld = (id: App) => {
  const other = otherAddress(id);
  return other !== undefined && keepsOtherAddress(other);
};
// Does the other app hold this address (local or network) on port p, by serving or by holding?
const held = (id: App, wantLocal: boolean, p: Port) => {
  const o = other(id);
  if (port[o] !== p) return false;
  return (
    (serves(o) && local(o) === wantLocal) ||
    ((state[o] === "held" || state[o] === "failing" || state[o] === "bound") &&
      otherAddress(o) !== undefined &&
      localOther(o) === wantLocal) ||
    (wantLocal && serves(o) && keepsHeld(o))
  );
};
const busy = (id: App, p: Port) => held(id, true, p) || held(id, false, p);
const localAnswersForB = () =>
  bIsNetwork && state.b === "ready" && serves("a") && port.a === port.b;

export function setUp(
  network: boolean,
  withPolicy: boolean,
  aConfigured: boolean,
  bConfigured: boolean,
) {
  if (set) return;
  set = true;
  policy = withPolicy;
  bIsNetwork = network && !withPolicy;
  configured = { a: aConfigured, b: bConfigured };
}
// findFreePort: sees listeners, holds nothing.
export function scan(id: App) {
  if (!set || state[id] !== "off") return;
  if (!configured[id] && busy(id, 1)) port[id] = 2;
  state[id] = "chosen";
}
// holdOtherAddress; under a policy refuseAnsweredPort, then closeTailscaleServeTo.
export function hold(id: App) {
  if (state[id] !== "chosen") return;
  const claim = claimPort(!policy, true);
  const taken = busy(id, port[id]);
  if (claim === "hold-other-address") {
    const other = otherAddressFor(local(id), true);
    if (policy && other === "0.0.0.0") listenedWide = true;
    if (other !== undefined && held(id, other === "127.0.0.1", port[id])) state[id] = "refused";
    else state[id] = "held";
    return;
  }
  if (!taken) state[id] = "held";
  // closeTailscaleServeTo finds the port busy too, should refuseAnsweredPort let it through.
  else if (claim === "refuse-if-answered" || reportsBusyPort(true)) state[id] = "refused";
  else stuck = true;
}
// The HTTP server listens; EADDRINUSE only for the same address.
export function bind(id: App) {
  if (state[id] !== "held") return;
  state[id] = held(id, local(id), port[id]) ? "failing" : "bound";
  if (localAnswersForB()) answeredByOther = true;
}
// A server that could not bind keeps the other address until its process ends.
export function exit(id: App) {
  if (state[id] === "failing") state[id] = "refused";
}
export function release(id: App) {
  if (state[id] === "bound") state[id] = "open";
}
export function becomeReady(id: App) {
  if (state[id] !== "open") return;
  state[id] = "ready";
  if (localAnswersForB()) answeredByOther = true;
}
// answerOn keeps 127.0.0.1 for a server on 0.0.0.0. Other programs need not hold both addresses.
export function strangerTakesLocalAddress() {
  if (state.b === "ready" && bIsNetwork && !keepsHeld("b")) strangerAnswers = true;
}
// handlePrimaryPortInUse in DesktopBackendPool.ts.
export function react(id: App) {
  if (state[id] !== "refused") return;
  const plan = planPortInUse(configured[id], moves[id], LIMIT);
  if (plan === "configured") {
    state[id] = "told";
  } else if (plan === "out-of-ports") {
    if (!crashed) toldWithFreePorts = true;
    state[id] = "told";
  } else if (plan === "move") {
    if (configured[id]) changedConfigured = true;
    const bindHost = local(id) ? "127.0.0.1" : "0.0.0.0";
    let next = portSearchStart(port[id], bindHost) as Port;
    if (next < 5 && busy(id, next)) next = (next + 1) as Port;
    port[id] = next > 5 ? 5 : next;
    moves[id] = (moves[id] + 1) as 0 | 1 | 2;
    state[id] = "chosen";
  } else {
    // Started again on the same port, with nothing said.
    stuck = true;
    state[id] = "chosen";
  }
}
// The app keeps trying in the background after telling the user.
export function tryAgain(id: App) {
  if (state[id] === "told" && !busy(id, port[id])) state[id] = "chosen";
}
// A ready server dies and is started again on its port.
export function crash(id: App) {
  if (state[id] === "ready") {
    state[id] = "chosen";
    moves[id] = 0;
    crashed = true;
  }
}

export const policyNeverListensOnTheNetwork = () => !listenedWide;
export const neverBothReadyOnOnePort = () =>
  !(state.a === "ready" && state.b === "ready" && port.a === port.b);
export const anotherAppNeverAnswers = () => !answeredByOther;
export const strangerNeverAnswersForALiveServer = () => !strangerAnswers;
export const configuredPortNeverChanges = () =>
  !changedConfigured && (!configured.a || port.a === 1) && (!configured.b || port.b === 1);
export const neverStuckSilently = () => !stuck;
// Unless servers also crash, two apps always find room; only a configured port needs the user.
export const twoAppsBothStart = () => !toldWithFreePorts;

// Run: npx tla@0.0.22 <this file> -noTE. It has too many states for the checker that reads tla/.
// Turning off any rule set to `true` must break a property.
// Two apps with separate T3 homes, where 127.0.0.1 and 0.0.0.0 can share a port (macOS, Windows).
// App a is local-only; b's mode is chosen.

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
const MOVES: boolean = true; // false = main: start again on the same port
const HOLDS_BOTH: boolean = true;
const KEEPS_CONFIGURED: boolean = true;
const NETWORK_KEEPS_LOCAL: boolean = true;
const DIFFERENT_STEPS: boolean = true;
const TELLS: boolean = true;
const POLICY_REPORTS_PORT: boolean = true; // false = a policy refusal, retried on the same port
const POLICY_LISTENS_LOCALLY: boolean = true;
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
// Does the other app hold this address (local or network) on port p, by serving or by holding?
const held = (id: App, wantLocal: boolean, p: Port) => {
  const o = other(id);
  if (port[o] !== p) return false;
  return (
    (serves(o) && local(o) === wantLocal) ||
    (HOLDS_BOTH &&
      !policy &&
      (state[o] === "held" || state[o] === "failing" || state[o] === "bound") &&
      local(o) !== wantLocal) ||
    (NETWORK_KEEPS_LOCAL && serves(o) && !local(o) && wantLocal)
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
  if (policy) {
    if (!POLICY_LISTENS_LOCALLY) listenedWide = true;
    if (!busy(id, port[id])) state[id] = "held";
    else if (POLICY_REPORTS_PORT) state[id] = "refused";
    else stuck = true;
    return;
  }
  state[id] = HOLDS_BOTH && held(id, !local(id), port[id]) ? "refused" : "held";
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
  if (state.b === "ready" && bIsNetwork && !NETWORK_KEEPS_LOCAL) strangerAnswers = true;
}
// handlePrimaryPortInUse in DesktopBackendPool.ts.
export function react(id: App) {
  if (state[id] !== "refused") return;
  if (configured[id] && KEEPS_CONFIGURED) {
    if (TELLS) state[id] = "told";
    else stuck = true;
    return;
  }
  if (!MOVES) {
    stuck = true;
    state[id] = "chosen";
    return;
  }
  if (moves[id] === LIMIT) {
    if (!crashed) toldWithFreePorts = true;
    if (TELLS) state[id] = "told";
    else stuck = true;
    return;
  }
  if (configured[id]) changedConfigured = true;
  const step = DIFFERENT_STEPS && id === "b" && bIsNetwork ? 2 : 1;
  let next = (port[id] + step) as Port;
  if (next < 5 && busy(id, next)) next = (next + 1) as Port;
  port[id] = next > 5 ? 5 : next;
  moves[id] = (moves[id] + 1) as 0 | 1 | 2;
  state[id] = "chosen";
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

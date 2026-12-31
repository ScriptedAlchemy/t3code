// Plugin setup of a Codex home while a session starts; codexSessionDecisions.ts is production code.
// Assumed: setup.ts of codex-computer-use (in t3-plugins) leaves a home that already chose alone and
// loses its write once config.toml changed, and ensureInitialized in CodexAdapter.ts waits for the
// plugin call before it returns, so setup ends before the first thread loads.

import {
  callsSessionPlugins,
  duringCall,
} from "../apps/server/src/plugins/codexSessionDecisions.ts";

let home: "unset" | "off" | "on" = "unset";
let version = 0;
let peekaboo = false;
/** "ready" once ensureInitialized has returned, so a thread can load. */
let phase: "idle" | "starting" | "ready" = "idle";
/** The host's call to the plugin. "late" is a timed out call whose plugin still wants to write. */
let call: "none" | "open" | "late" = "none";
let seen: { home: "unset" | "off" | "on"; version: number } = { home: "unset", version: 0 };
let threads = false;
let overruled = false;
let wrote = false;
let wroteAfterThreads = false;

export function installPeekaboo() {
  if (phase !== "idle" || peekaboo) return;
  peekaboo = true;
}

export function userTurnsOff() {
  if (home === "off") return;
  home = "off";
  version = version + 1;
}

export function startSession() {
  if (phase !== "idle") return;
  phase = "starting";
}

export function callPlugin() {
  if (phase !== "starting" || call !== "none") return;
  if (!callsSessionPlugins(peekaboo)) {
    phase = "ready";
    return;
  }
  seen = { home, version };
  call = "open";
}

const write = () => {
  if (seen.home !== "unset" || version !== seen.version) return;
  if (home === "off") overruled = true;
  if (threads) wroteAfterThreads = true;
  home = "on";
  version = version + 1;
  wrote = true;
};

const request = (open: boolean) => duringCall(open, write, () => {});

export function pluginWrites() {
  if (call !== "open") return;
  request(true);
  call = "none";
  phase = "ready";
}

export function callTimesOut() {
  if (call !== "open") return;
  call = "late";
  phase = "ready";
}

export function latePluginWrites() {
  if (call !== "late") return;
  call = "none";
  request(false);
}

export function startThread() {
  if (threads || phase !== "ready") return;
  threads = true;
}

export const theUsersChoiceStays = () => !overruled;
export const oneToolControlsTheMac = () => !(peekaboo && wrote);
export const threadsSeeTheFinishedSetup = () => !wroteAfterThreads;

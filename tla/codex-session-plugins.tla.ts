// Plugin setup of a Codex home while a session starts; codexSessionDecisions.ts is production code.
// Setup ending before the first thread loads is checked in CodexAdapter.test.ts. Assumed: setup.ts
// of codex-computer-use (in t3-plugins) leaves a home that already chose alone and loses its write
// once config.toml changed after it read it.

import {
  callsSessionPlugins,
  duringCall,
} from "../apps/server/src/plugins/codexSessionDecisions.ts";

let home: "unset" | "off" | "on" = "unset";
let version = 0;
let nativeInput = false;
/** "ready" once ensureInitialized has returned, so a thread can load. */
let phase: "idle" | "starting" | "ready" = "idle";
/** The host's call to the plugin. "late" is a timed out call whose plugin still wants to write. */
let call: "none" | "open" | "late" = "none";
let seen: { home: "unset" | "off" | "on"; version: number } = { home: "unset", version: 0 };
let threads = false;
let overruled = false;
let wrote = false;
let wroteAfterThreads = false;

export function installNativeInput() {
  if (phase !== "idle" || nativeInput) return;
  nativeInput = true;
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
  if (!callsSessionPlugins(nativeInput)) {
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
export const oneToolControlsTheMac = () => !(nativeInput && wrote);
export const threadsSeeTheFinishedSetup = () => !wroteAfterThreads;

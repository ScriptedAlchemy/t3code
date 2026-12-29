// A plugin that sets up a separate Codex home while a session starts. See CodexSessionPlugins.ts,
// ensureInitialized in CodexAdapter.ts and setup.ts of the codex-computer-use plugin.

// Codex reads its tools when a thread loads, so setup ends before the first one.
const SETUP_BEFORE_THREADS: boolean = true;
// A home that already turned the tool on or off is left alone.
const HOME_CHOICE_WINS: boolean = true;
// Codex refuses the write if config.toml changed after the plugin read it.
const WRITE_CHECKS_VERSION: boolean = true;
// While Peekaboo controls the Mac, the host does not call session plugins.
const PEEKABOO_ALONE: boolean = true;
// A call that timed out can no longer reach Codex.
const REQUEST_ENDS_WITH_CALL: boolean = true;

let home: "unset" | "off" | "on" = "unset";
let version = 0;
let peekaboo = false;
let phase: "idle" | "starting" | "checking" | "ready" = "idle";
let seen: { home: "unset" | "off" | "on"; version: number } = { home: "unset", version: 0 };
// A timed out plugin call that still wants to write.
let late = false;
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
  if (phase !== "starting") return;
  if (peekaboo && PEEKABOO_ALONE) {
    phase = "ready";
    return;
  }
  seen = { home, version };
  phase = "checking";
}

const write = () => {
  if (HOME_CHOICE_WINS && seen.home !== "unset") return;
  if (WRITE_CHECKS_VERSION && version !== seen.version) return;
  if (home === "off") overruled = true;
  if (threads) wroteAfterThreads = true;
  home = "on";
  version = version + 1;
  wrote = true;
};

export function pluginWrites() {
  if (phase !== "checking") return;
  write();
  phase = "ready";
}

export function callTimesOut() {
  if (phase !== "checking") return;
  late = true;
  phase = "ready";
}

export function latePluginWrites() {
  if (!late) return;
  late = false;
  if (!REQUEST_ENDS_WITH_CALL) write();
}

export function startThread() {
  if (threads || phase === "idle") return;
  if (SETUP_BEFORE_THREADS && phase !== "ready") return;
  threads = true;
}

export const theUsersChoiceStays = () => !overruled;
export const oneToolControlsTheMac = () => !(peekaboo && wrote);
export const threadsSeeTheFinishedSetup = () => !wroteAfterThreads;

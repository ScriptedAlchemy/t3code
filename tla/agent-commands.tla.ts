// A plugin can answer a program such as `gh` for the agents T3 starts. Provider environments are
// built once, often before any plugin has started, and an agent keeps the one it began with. This
// checks the protocol, not the server. Each switch is one rule; false is the gap it closes.

// AgentCommands: the saved selection, not the running plugin, puts the folder on PATH.
const PATH_FOLLOWS_SELECTION: boolean = true;
// AgentCommands.make: scripts a crashed server left are removed before anything else starts.
const CLEARS_LEFTOVERS: boolean = true;
// AgentCommands.install: the scripts go when the plugin's scope closes.
const REMOVES_ON_STOP: boolean = true;

let server: "down" | "starting" | "up" = "down";
let selected = true;
/** The selection the running server read. A saved change needs a restart. */
let loaded = false;
let running = false;
let script = false;
let agent: "none" | "plain" | "with-folder" = "none";
let answered: "none" | "plugin" | "own" = "none";
let pluginRanAtCall = false;

export function select(on: boolean) {
  selected = on;
}

export function start() {
  if (server !== "down") return;
  server = "starting";
  loaded = selected;
  if (CLEARS_LEFTOVERS) script = false;
}

export function startAgent() {
  if (server === "down" || agent !== "none") return;
  agent = (PATH_FOLLOWS_SELECTION ? loaded : running) ? "with-folder" : "plain";
}

/** Activation can fail, and then the server is up without the plugin. */
export function activate(works: boolean) {
  if (server !== "starting") return;
  server = "up";
  running = loaded && works;
  if (running) script = true;
}

export function stopPlugin() {
  if (!running) return;
  running = false;
  if (REMOVES_ON_STOP) script = false;
}

export function crash() {
  if (server === "down") return;
  server = "down";
  running = false;
  agent = "none";
  answered = "none";
}

export function callProgram() {
  if (server !== "up" || agent === "none") return;
  answered = agent === "with-folder" && script ? "plugin" : "own";
  pluginRanAtCall = running;
}

export function hangUp() {
  answered = "none";
}

export const runningPluginAnswersEveryAgent = () => !(answered === "own" && pluginRanAtCall);
export const stoppedPluginAnswersNobody = () => !(answered === "plugin" && !pluginRanAtCall);

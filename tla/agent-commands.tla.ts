// Agents keep the environment they started with, often from before any plugin ran. Decisions come
// from agentCommandsDecisions.ts; servers, files and agents are modeled: the protocol is checked.

import {
  agentPathFolder,
  leftoverCommandTrees,
  retiredCommandFiles,
} from "../apps/server/src/plugins/agentCommandsDecisions.ts";

let server: "down" | "starting" | "up" = "down";
let selected = true;
/** The selection the running server read. A saved change needs a restart. */
let loaded = false;
let running = false;
/** The command's files in this server's folder. Each server makes a fresh folder. */
let script = false;
let launcher = false;
/** An agent can outlive its server, and then its PATH names that server's folder. */
let agent: "none" | "plain" | "with-folder" | "earlier" = "none";
/** Whether that earlier server's folder still has the command. */
let leftover = false;
let answered: "none" | "plugin" | "own" = "none";
let pluginRanAtCall = false;

export function select(on: boolean) {
  selected = on;
}

export function start() {
  if (server !== "down") return;
  server = "starting";
  loaded = selected;
  if (agent === "with-folder") leftover = script && launcher;
  if (agent !== "none") agent = "earlier";
  script = false;
  launcher = false;
  for (const _tree of leftoverCommandTrees("agent-commands")) leftover = false;
}

export function startAgent() {
  if (server === "down" || (agent !== "none" && agent !== "earlier")) return;
  agent = agentPathFolder(loaded, "server") === undefined ? "plain" : "with-folder";
  leftover = false;
  answered = "none";
}

/** Activation can fail, and then the server is up without the plugin. */
export function activate(works: boolean) {
  if (server !== "starting") return;
  server = "up";
  running = loaded && works;
  if (running) {
    script = true;
    launcher = true;
  }
}

export function stopPlugin() {
  if (!running) return;
  running = false;
  for (const file of retiredCommandFiles("script", "launcher", "script")) {
    if (file === "script") script = false;
    if (file === "launcher") launcher = false;
  }
}

/** Nothing is cleaned up, and agents can live on. */
export function crash() {
  if (server === "down") return;
  server = "down";
  running = false;
  answered = "none";
}

export function callProgram() {
  if (server !== "up" || agent === "none") return;
  const found = agent === "earlier" ? leftover : agent === "with-folder" && script && launcher;
  answered = found ? "plugin" : "own";
  pluginRanAtCall = running;
}

export function hangUp() {
  answered = "none";
}

/** Agents this server started. An earlier server's agents keep its folder. */
export const runningPluginAnswersEveryAgent = () =>
  !(agent !== "earlier" && answered === "own" && pluginRanAtCall);
export const stoppedPluginAnswersNobody = () => !(answered === "plugin" && !pluginRanAtCall);

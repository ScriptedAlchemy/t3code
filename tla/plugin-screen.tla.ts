// One plugin screen: submits, links to other parameters, and a plugin that restarts meanwhile.
// Production: pluginScreenQuery (the web and both mobile screens) and environmentRpcKey (the query
// atoms under createPluginScreenAtoms). Modeled: the server, the order of answers and the restart.
import { pluginScreenQuery } from "../packages/client-runtime/src/pluginCatalog/screenRequest.ts";
import type { PluginScreenQuery } from "../packages/client-runtime/src/pluginCatalog/screens.ts";
import { environmentRpcKey } from "../packages/client-runtime/src/state/environmentRpcKey.ts";

let generation = 0;
// What the page asks for now, and the key it reads that under.
let asked = 0;
let askedKey = "";
// Requests by parameters: their key, the generation they named, and what answered them.
let pending0 = false;
let pending1 = false;
let key0 = "";
let key1 = "";
let sent0 = 0;
let sent1 = 0;
let answer0 = -1;
let answer1 = -1;
let shown = -1;
let shownGeneration = -1;
let stale = false;

// The screen as the catalog names it now.
const keyOf = (parameters: number) => {
  const screen = {
    localId: "screen",
    operationId: "read",
    scope: "environment",
    source: { pluginId: "plugin", generation: generation === 0 ? "first" : "second" },
  } as unknown as PluginScreenQuery["screen"];
  return environmentRpcKey({
    environmentId: "environment",
    input: pluginScreenQuery(screen, null, { submitted: parameters === 1 }, "en"),
  });
};

// A request the page already reads under the same key is not sent again.
const ask = () => {
  const key = keyOf(asked);
  if (key === askedKey) return;
  askedKey = key;
  if (asked === 0) {
    pending0 = true;
    key0 = key;
    sent0 = generation;
    answer0 = -1;
  } else {
    pending1 = true;
    key1 = key;
    sent1 = generation;
    answer1 = -1;
  }
};

export function open() {
  if (shown !== -1 || pending0) return;
  ask();
}

export function submit() {
  if (asked === 1 || shown !== 0) return;
  asked = 1;
  ask();
}

export function restartPlugin() {
  if (generation === 1) return;
  generation = 1;
  // The catalog names the new generation.
  if (pending0 || pending1 || shown !== -1) ask();
}

export function serverAnswers(parameters: 0 | 1) {
  if (parameters === 0 ? !pending0 || answer0 !== -1 : !pending1 || answer1 !== -1) return;
  const from = parameters === 0 ? sent0 : sent1;
  // The server refuses a request for a generation that no longer runs.
  if (from !== generation) {
    if (parameters === 0) pending0 = false;
    else pending1 = false;
    return;
  }
  if (parameters === 0) answer0 = from;
  else answer1 = from;
}

export function answerArrives(parameters: 0 | 1) {
  const answer = parameters === 0 ? answer0 : answer1;
  if (answer === -1) return;
  if (parameters === 0) {
    pending0 = false;
    answer0 = -1;
  } else {
    pending1 = false;
    answer1 = -1;
  }
  // The page shows only what is kept under the key it reads.
  if ((parameters === 0 ? key0 : key1) !== askedKey) return;
  if (parameters !== asked) stale = true;
  shown = parameters;
  shownGeneration = answer;
}

export const neverShowsAnOlderSubmit = () => !stale;
export const settledPageIsFromTheRunningPlugin = () =>
  pending0 || pending1 || shown === -1 || shownGeneration === generation;

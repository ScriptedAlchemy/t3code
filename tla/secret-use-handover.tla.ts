// Moving "approve each use of a secret" from the host to a plugin. Without it, an answered secret
// is kept for 24 hours for one use. See SecretUsePolicy.ts and SecretRequests.ts.

// An install from before the plugin existed goes on asking after the update.
const HOST_HOLDS_AFTER_UPDATE: boolean = true;
// Installing or enabling the plugin is not enough: it has to run.
const HANDS_OVER_ONCE_PLUGIN_RUNS: boolean = true;
// While an enabled plugin starts, nobody knows yet whether it will.
const STARTING_PLUGIN_COUNTS: boolean = true;
// A card says how its answer is used, so losing the plugin cannot change an open one.
const CARD_KEEPS_ITS_RULE: boolean = true;
// A card that does not ask only because the enabled plugin cannot run says so.
const CARD_TELLS_PLUGIN_IS_DOWN: boolean = true;

let held = HOST_HOLDS_AFTER_UPDATE;
let enabled = false;
// What this server started with. Changes apply at the next restart.
let selected = false;
let plugin: "off" | "starting" | "on" = "off";
let pluginHasRun = false;
let card: "none" | "open" | "answered" | "used" = "none";
let cardAsks = false;
// The card does not ask only because the enabled plugin cannot run.
let cardFellBack = false;
let cardTells = false;
let kept: "nothing" | "approval" | "value" = "nothing";
let keptBeforePlugin = false;
let keptWhileStarting = false;

const eachUse = () => held || plugin === "on" || (STARTING_PLUGIN_COUNTS && plugin === "starting");

// Changes in Settings apply at the next restart.
export function setEnabled(value: boolean) {
  if (enabled === value) return;
  enabled = value;
}

export function restart() {
  selected = enabled;
  plugin = enabled ? "starting" : "off";
  card = "none";
  cardAsks = false;
  cardFellBack = false;
  cardTells = false;
  // Approvals live in memory. A kept value survives, but its request does not matter here.
  kept = "nothing";
}

export function pluginStarts() {
  if (plugin !== "starting") return;
  plugin = "on";
  pluginHasRun = true;
}

export function pluginFails() {
  if (plugin === "off") return;
  plugin = "off";
}

export function handOver() {
  if (!held || !(HANDS_OVER_ONCE_PLUGIN_RUNS ? plugin === "on" : enabled)) return;
  held = false;
}

export function openCard() {
  if (card !== "none") return;
  card = "open";
  cardAsks = eachUse();
  cardFellBack = !held && selected && plugin === "off";
  cardTells = CARD_TELLS_PLUGIN_IS_DOWN && cardFellBack;
}

export function answerCard() {
  if (card !== "open") return;
  card = "answered";
  if (eachUse() || (CARD_KEEPS_ITS_RULE && cardAsks)) {
    kept = "approval";
    return;
  }
  kept = "value";
  if (!pluginHasRun) keptBeforePlugin = true;
  if (plugin === "starting") keptWhileStarting = true;
}

// Time ran out, the run stopped or the vault's settings changed.
export function approvalEnds() {
  if (kept !== "approval") return;
  kept = "nothing";
}

export function useSecret() {
  if (kept === "nothing") return;
  kept = "nothing";
  card = "used";
}

export const updateLeavesNoGap = () => !keptBeforePlugin;
export const startingPluginIsNotSkipped = () => !keptWhileStarting;
export const openCardKeepsItsRule = () => !(cardAsks && kept === "value");
export const cardNeverFallsBackSilently = () => !cardFellBack || cardTells;
export const cardTellsOnlyWhenNothingAsks = () => !(cardTells && cardAsks);
export const onlyAnsweredSecretsAreKept = () => kept === "nothing" || card === "answered";
export const failedPluginLeavesUpstream = () => held || plugin !== "off" || !eachUse();

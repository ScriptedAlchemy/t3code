// TLA-ts model: the code search choice stays with the source it was made for, and clearing it is said.
// `forget` and `activate` are the writes of `select` in FeaturePluginInstaller.ts, `settle` is
// withClearedNotice. An update from the same source keeps the choice even if it lost code search.
// Run `npx tla@0.0.22 <this file> -noTE`.
import { clearedCodeSearch } from "./codeSearchChoice.ts";

// Files from another source count as another plugin.
const FORGETS_ON_SOURCE_CHANGE: boolean = true;
// A plugin that leaves the selection takes its choice along.
const FORGETS_ON_UNINSTALL: boolean = true;
// A crash may leave a plugin without its choice, never a choice with other files.
const FORGETS_BEFORE_ACTIVATION: boolean = true;
// Choosing takes the same lock as installing.
const CHOICE_WAITS_FOR_CHANGE: boolean = true;
// Choosing needs an enabled release that answers code queries.
const CHOICE_NEEDS_CODE: boolean = true;
const SAYS_SO_ON_SUCCESS: boolean = true;
const SAYS_SO_ON_FAILURE: boolean = true;

type Source = "registry" | "local";
type Release = { source: Source | "none"; code: boolean; enabled: boolean };

const none: Release = { source: "none", code: false, enabled: false };

let active: Release = none;
let previous: Release = none;
let next: Release = none;
let phase: "idle" | "started" | "forgotten" | "activated" | "written" = "idle";
// The saved choice, and the source of the files it was made for.
let choice: { saved: boolean; source: Source | "none"; code: boolean } = {
  saved: false,
  source: "none",
  code: false,
};
let hadChoice = false;
let outcome: "none" | "succeeded" | "failed" | "crashed" = "none";
let cleared = false;
let told = false;

function start(target: Release) {
  next = target;
  hadChoice = choice.saved;
  cleared = false;
  told = false;
  outcome = "none";
  phase = "started";
}

export function install(source: Source, code: boolean) {
  if (phase !== "idle") return;
  start({ source, code, enabled: true });
}

export function setEnabled(enabled: boolean) {
  if (phase !== "idle" || active.source === "none" || active.enabled === enabled) return;
  start({ source: active.source, code: active.code, enabled });
}

export function uninstall() {
  if (phase !== "idle" || active.source === "none") return;
  start(none);
}

export function rollback() {
  if (phase !== "idle" || previous.source === "none") return;
  start(previous);
}

export function choose() {
  if (CHOICE_WAITS_FOR_CHANGE && phase !== "idle") return;
  if (active.source === "none") return;
  if (CHOICE_NEEDS_CODE && (!active.enabled || !active.code)) return;
  choice = { saved: true, source: active.source, code: active.code };
}

export function turnOff() {
  if (phase !== "idle") return;
  choice = { saved: false, source: "none", code: false };
}

export function forget() {
  if (phase !== (FORGETS_BEFORE_ACTIVATION ? "started" : "activated")) return;
  const from = FORGETS_BEFORE_ACTIVATION ? active.source : previous.source;
  const forgets =
    next.source === "none"
      ? FORGETS_ON_UNINSTALL
      : FORGETS_ON_SOURCE_CHANGE && from !== next.source;
  if (forgets && choice.saved) {
    cleared = true;
    choice = { saved: false, source: "none", code: false };
  }
  phase = FORGETS_BEFORE_ACTIVATION ? "forgotten" : "written";
}

export function activate() {
  if (phase !== (FORGETS_BEFORE_ACTIVATION ? "forgotten" : "started")) return;
  // Uninstalling also leaves the rollback selection.
  previous = next.source === "none" ? none : active;
  active = next;
  phase = FORGETS_BEFORE_ACTIVATION ? "written" : "activated";
}

function settle(result: "succeeded" | "failed", says: boolean) {
  const lost = clearedCodeSearch(
    hadChoice ? "plugin" : undefined,
    choice.saved ? "plugin" : undefined,
  );
  told = says && lost !== undefined;
  outcome = result;
  phase = "idle";
}

export function succeed() {
  if (phase === "written") settle("succeeded", SAYS_SO_ON_SUCCESS);
}

export function fail() {
  if (phase === "started" || phase === "forgotten") settle("failed", SAYS_SO_ON_FAILURE);
}

// The process dies, so it can say nothing. The next start reads what was written.
export function crash() {
  if (phase === "idle") return;
  outcome = "crashed";
  phase = "idle";
}

export const choiceStaysWithItsSource = () => !choice.saved || choice.source === active.source;
export const choiceNamesAnInstalledPlugin = () => !choice.saved || active.source !== "none";
export const onlyCodePluginsAreChosen = () => !choice.saved || choice.code;
export const clearingIsNeverSilent = () =>
  outcome === "none" || outcome === "crashed" || told === cleared;

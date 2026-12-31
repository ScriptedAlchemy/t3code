// The code search choice stays with the source it was made for, and clearing it is said. The rules
// are codeSearchChoice.ts. Assumed: `select` in FeaturePluginInstaller.ts forgets before it activates,
// and choosing takes the same lock as installing. An update from the same source keeps the choice.
import {
  changedPlugins,
  clearedCodeSearch,
  failedWith,
  mayChooseIntelligence,
  replacesSource,
  succeededWith,
} from "./codeSearchChoice.ts";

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
  if (phase !== "idle" || active.source === "none") return;
  if (!mayChooseIntelligence(active.enabled, active.code)) return;
  choice = { saved: true, source: active.source, code: active.code };
}

export function turnOff() {
  if (phase !== "idle") return;
  choice = { saved: false, source: "none", code: false };
}

const installed = (release: Release) => new Set(release.source === "none" ? [] : ["plugin"]);

export function forget() {
  if (phase !== "started") return;
  const replaced =
    active.source !== "none" &&
    next.source !== "none" &&
    replacesSource(active.source, next.source);
  const changed = changedPlugins(
    installed(active),
    installed(next),
    new Set(replaced ? ["plugin"] : []),
  );
  if (changed.has("plugin") && choice.saved) {
    cleared = true;
    choice = { saved: false, source: "none", code: false };
  }
  phase = "forgotten";
}

export function activate() {
  if (phase !== "forgotten") return;
  // Uninstalling also leaves the rollback selection.
  previous = next.source === "none" ? none : active;
  active = next;
  phase = "written";
}

function settle(result: "succeeded" | "failed") {
  const lost = clearedCodeSearch(
    hadChoice ? "plugin" : undefined,
    choice.saved ? "plugin" : undefined,
  );
  const notice = lost === undefined ? undefined : "cleared";
  told =
    result === "succeeded"
      ? succeededWith(0, notice).notice !== undefined
      : failedWith("failed", notice) !== "failed";
  outcome = result;
  phase = "idle";
}

export function succeed() {
  if (phase === "written") settle("succeeded");
}

export function fail() {
  if (phase === "started" || phase === "forgotten") settle("failed");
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

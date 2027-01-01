// Plugin `a/b`'s page watches and commands while its release is replaced or withdrawn and grants
// are lost; `x/y` shares a linked-items strip with it. Which calls pass and which frames reach a
// page is featureBridgeRules.ts, as host.ts and featureBridge.ts call it; the rest is modeled.
import { mayCallFeature, watchRevoked } from "./featureBridgeRules.ts";

/** The running generation of `a/b`'s release; "" once it is withdrawn. */
let generation = "g1";
let canRead = true;
let canOperate = true;
/** The generation a running watch started on; "" when no watch runs. */
let watching = "";
let frameFromAnotherRelease = false;
let frameWithoutGrant = false;
let commandWithoutOperate = false;
let calledAnotherPlugin = false;
let commandAsAnotherRelease = false;

/** The releases the host admits: `a/b` at release `r`, and `x/y`. */
const feature = () => ({
  canOperate,
  config: {
    featurePlugins: [
      { pluginId: "a/b", releaseId: "r" },
      { pluginId: "x/y", releaseId: "s" },
    ],
  },
});
/** `a/b`'s page is its navigation page or its workspace panel, which the same rule binds. */
let surface: "navigation.page" | "workspace.panel" = "navigation.page";
const mount = () => ({
  surface,
  contributionId: "a/b/page",
  feature: feature(),
});
/** One page runs both plugins' views; the host cannot tell which of them calls. */
const strip = () => ({ surface: "view", feature: feature() });

/** What the host's current catalog and grants admit for `a/b`. */
const admission = () =>
  !canRead
    ? { available: false as const, code: "forbidden" as const }
    : generation === ""
      ? { available: false as const, code: "unavailable" as const }
      : { available: true as const, generation };

export function startWatch() {
  if (watching !== "" || !mayCallFeature(mount(), { pluginId: "a/b", releaseId: "r" }, "read"))
    return;
  const now = admission();
  if (now.available) watching = now.generation;
}

export function replaceRelease() {
  if (generation === "g1") generation = "g2";
}

export function withdrawRelease() {
  generation = "";
}

export function loseRead() {
  canRead = false;
}

export function loseOperate() {
  canOperate = false;
}

/** The server sends the next frame; the host forwards it only while it still admits the watch. */
export function serverEmitsFrame() {
  if (watching === "") return;
  if (watchRevoked(watching, admission()) !== null) {
    watching = "";
    return;
  }
  if (generation !== "" && generation !== watching) frameFromAnotherRelease = true;
  if (!canRead || generation === "") frameWithoutGrant = true;
}

export function pageCommands() {
  if (mayCallFeature(mount(), { pluginId: "a/b", releaseId: "r" }, "command") && !canOperate)
    commandWithoutOperate = true;
}

/** `a/b/c` is another plugin whose ID starts like `a/b`'s. */
export function openAsWorkspacePanel() {
  surface = "workspace.panel";
}

export function pageCallsAnotherPlugin() {
  if (mayCallFeature(mount(), { pluginId: "a/b/c", releaseId: "r" }, "read"))
    calledAnotherPlugin = true;
}

/** `x/y`'s view in the shared strip names `a/b` to command as it. */
export function stripCommandsAsAnotherPlugin() {
  if (mayCallFeature(strip(), { pluginId: "a/b", releaseId: "r" }, "command"))
    commandAsAnotherRelease = true;
}

/** `a/b`'s page names a release of `a/b` the host no longer runs. */
export function pageCommandsAsOldRelease() {
  if (mayCallFeature(mount(), { pluginId: "a/b", releaseId: "r0" }, "command"))
    commandAsAnotherRelease = true;
}

export const noFrameFromAnotherRelease = () => !frameFromAnotherRelease;
export const noFrameWithoutGrant = () => !frameWithoutGrant;
export const noCommandWithoutOperate = () => !commandWithoutOperate;
export const noCallToAnotherPlugin = () => !calledAnotherPlugin;
export const noCommandAsAnotherRelease = () => !commandAsAnotherRelease;

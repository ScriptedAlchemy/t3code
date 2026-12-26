import { DESKTOP_RELAUNCH_EVENT } from "@t3tools/contracts/desktopBootstrap";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const RELAUNCH_STATE_KEY = "t3code:relaunch-state:v1";

/** What the page of a relaunched desktop app shows again. Drafts save themselves on the same event. */
const RelaunchState = Schema.Struct({
  hash: Schema.String,
  popouts: Schema.Array(ScopedThreadRef),
});
const encode = Schema.encodeSync(Schema.fromJsonString(RelaunchState));
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(RelaunchState));

let popoutsToReopen: ReadonlyArray<ScopedThreadRef> = [];

/** Runs before the router reads the address. The state applies once, to the start after its save. */
export function restoreRelaunchState(): void {
  const saved = localStorage.getItem(RELAUNCH_STATE_KEY);
  if (saved === null) return;
  localStorage.removeItem(RELAUNCH_STATE_KEY);
  const state = Option.getOrUndefined(decode(saved));
  if (state === undefined) return;
  popoutsToReopen = state.popouts;
  if (window.location.hash === "") window.history.replaceState(null, "", state.hash || "#/");
}

export function takePopoutsToReopen(): ReadonlyArray<ScopedThreadRef> {
  const popouts = popoutsToReopen;
  popoutsToReopen = [];
  return popouts;
}

export function saveStateOnRelaunch(readPopouts: () => ReadonlyArray<ScopedThreadRef>): () => void {
  const save = () =>
    localStorage.setItem(
      RELAUNCH_STATE_KEY,
      encode({ hash: window.location.hash, popouts: readPopouts() }),
    );
  window.addEventListener(DESKTOP_RELAUNCH_EVENT, save);
  return () => window.removeEventListener(DESKTOP_RELAUNCH_EVENT, save);
}

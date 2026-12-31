// A plugin's settings page on a phone runs in a page with no session. It asks the native client to
// save one field; the client checks the request, saves it and tells the page what now applies. The
// connection's write grant can end while the page is open, and the server may not keep a value.
// This checks the protocol, not the server. Each switch is one rule of it; false is a gap it closes.

// settingsPageHandlers `permitted`: the grant is read for each write, not taken from the mount.
const CHECKS_PERMISSION_PER_WRITE: boolean = true;
// settingsPageHandlers `pluginSettingStored`: the page is told a value only once the server kept it.
const CONFIRMS_STORED_VALUE: boolean = true;

let granted = true;
let saved = 0;
let shown = 0;
let step: "idle" | "asked" | "saving" = "idle";
let writtenWithoutGrant = false;

export function revoke() {
  granted = false;
}

export function pageAsks() {
  if (step === "idle" && shown === 0) step = "asked";
}

export function clientWrites() {
  if (step !== "asked") return;
  // The mount was writable, so without the per-write check every write passes.
  if (!(CHECKS_PERMISSION_PER_WRITE ? granted : true)) {
    step = "idle";
    return;
  }
  if (!granted) writtenWithoutGrant = true;
  step = "saving";
}

export function serverKeeps() {
  if (step !== "saving") return;
  saved = 1;
  shown = 1;
  step = "idle";
}

export function serverDrops() {
  if (step !== "saving") return;
  if (!CONFIRMS_STORED_VALUE) shown = 1;
  step = "idle";
}

export const noWriteWithoutGrant = () => !writtenWithoutGrant;
export const pageShowsWhatTheServerKept = () => shown === saved;

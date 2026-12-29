// Offering a plugin to people who had its feature on before it left T3 Code.
// See startPluginOffers. The page can reload at any step, which forgets everything but the saves.

// The old setting stays in the saved settings, so saving another setting does not erase it.
const KEEPS_OLD_SETTING: boolean = true;
// An offer needs the server's list to say that the plugin can be installed and is not.
const READS_CATALOG_FIRST: boolean = true;
// Finding the plugin installed counts as an answer.
const INSTALLED_IS_ANSWER: boolean = true;

let started = false;
let hadFeature = false;
let settingSaved = false;
let answered = false;
let installed = false;
let everInstalled = false;
let listed = false;
let catalogRead = false;
let toast = false;
let offeredWrongly = false;
let toldAfterRemoval = false;

export function startWithFeatureOn() {
  if (started) return;
  started = true;
  hadFeature = true;
  settingSaved = true;
}

export function startWithFeatureOff() {
  if (!started) started = true;
}

export function saveAnotherSetting() {
  if (started && !KEEPS_OLD_SETTING) settingSaved = false;
}

export function publishPlugin() {
  listed = true;
}

export function readCatalog() {
  if (!started || !settingSaved || answered) return;
  catalogRead = listed || installed;
}

export function offer() {
  if (!started || !settingSaved || answered || toast) return;
  if (READS_CATALOG_FIRST && !catalogRead) return;
  if (READS_CATALOG_FIRST && installed) {
    if (INSTALLED_IS_ANSWER) answered = true;
    return;
  }
  if (!hadFeature || !listed || installed) offeredWrongly = true;
  if (everInstalled) toldAfterRemoval = true;
  toast = true;
}

export function answer() {
  if (!toast) return;
  toast = false;
  answered = true;
}

export function install() {
  if (!started || !listed || installed || toast) return;
  installed = true;
  everInstalled = true;
}

// Uninstalling happens on a page that has read the list with the plugin in it.
export function uninstall() {
  if (!installed || (settingSaved && !answered && INSTALLED_IS_ANSWER)) return;
  installed = false;
}

export function reload() {
  toast = false;
  catalogRead = false;
}

/** Only people who had the feature get an offer, and only one they can act on. */
export function offersOnlyWhatHelps() {
  return !offeredWrongly;
}

/** Nobody who had the feature loses the offer before answering it. */
export function offerIsNotLost() {
  return !hadFeature || settingSaved || answered;
}

export function removedPluginStaysRemoved() {
  return !toldAfterRemoval;
}

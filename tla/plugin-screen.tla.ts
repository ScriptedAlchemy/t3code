// One plugin screen: submits, links to other parameters, and a plugin that restarts meanwhile.
// See createPluginScreenAtoms and the screens that use it in apps/web, apps/mobile and
// apps/mobile-nitro.

// An answer belongs to the request that asked for it, so an older one is never shown.
const ANSWER_IS_KEYED: boolean = true;
// The plugin's generation is part of the request, so a restarted plugin is asked again.
const REQUEST_NAMES_GENERATION: boolean = true;

let generation = 0;
// What the page asks for now.
let asked = 0;
let askedGeneration = 0;
// Requests in the order they were sent: which parameters, and what answered them.
let pending0 = false;
let pending1 = false;
let sent0 = 0;
let sent1 = 0;
let answer0 = -1;
let answer1 = -1;
let shown = -1;
let shownGeneration = -1;
let stale = false;

const send = () => {
  if (asked === 0) {
    pending0 = true;
    sent0 = generation;
    answer0 = -1;
  } else {
    pending1 = true;
    sent1 = generation;
    answer1 = -1;
  }
  askedGeneration = generation;
};

export function open() {
  if (shown !== -1 || pending0) return;
  send();
}

export function submit() {
  if (asked === 1 || shown !== 0) return;
  asked = 1;
  send();
}

export function restartPlugin() {
  if (generation === 1) return;
  generation = 1;
  // The catalog names the new generation, which changes the request the page makes.
  if (REQUEST_NAMES_GENERATION && (pending0 || pending1 || shown !== -1)) send();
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
  if (ANSWER_IS_KEYED && (parameters !== asked || answer !== askedGeneration)) return;
  if (parameters !== asked) stale = true;
  shown = parameters;
  shownGeneration = answer;
}

export const neverShowsAnOlderSubmit = () => !stale;
export const settledPageIsFromTheRunningPlugin = () =>
  pending0 || pending1 || shown === -1 || shownGeneration === generation;

// A native client rewinds a thread to a user message. Taps, the copy's save, the request and the
// server's answer come in any order the app allows, and a reply can be lost after the server
// applied the rewind. What the flow decides is threadRewindRules.ts, which rewindToUserMessage
// calls; the taps, storage and server are modeled.
import {
  afterRewindCopySave,
  keepsRewindCopy,
  mayStartRewind,
  rewindReply,
} from "./threadRewindRules.ts";

const THREAD = "env:thread";
const TAPS = 2;

type Stage = "saving" | "sending" | "waiting" | "done";
interface Flow {
  readonly stage: Stage;
  /** This rewind's copy of the message is in host storage. */
  readonly copy: boolean;
  /** The server rewound the thread, so the message left it. */
  readonly applied: boolean;
}

/** Threads with a rewind under way, as the production flow keeps them. */
let inFlight = new Set<string>();
let taps = 0;
let flows: Flow[] = [];
let sentWithoutCopy = false;
let sentAtOnce = false;
let refusedButKept = false;

const update = (index: number, next: Partial<Flow>) => {
  flows = flows.map((flow, each) => (each === index ? { ...flow, ...next } : flow));
};
const finish = (index: number, next: Partial<Flow>) => {
  update(index, { ...next, stage: "done" });
  const rest = new Set(inFlight);
  rest.delete(THREAD);
  inFlight = rest;
};
/** The newest rewind still under way, so a second one could race the first. */
const current = () => {
  for (let index = flows.length - 1; index >= 0; index -= 1) {
    if (flows[index]!.stage !== "done") return index;
  }
  return -1;
};

/** The user taps "Edit from here", maybe twice. */
export function tap() {
  if (taps >= TAPS) return;
  taps += 1;
  if (!mayStartRewind(inFlight, THREAD)) return;
  inFlight = new Set([...inFlight, THREAD]);
  flows = [...flows, { stage: "saving", copy: false, applied: false }];
}

function settleSave(saved: boolean) {
  const index = current();
  if (index < 0 || flows[index]!.stage !== "saving") return;
  if (saved) update(index, { copy: true });
  if (afterRewindCopySave(saved) === "dispatch") update(index, { stage: "sending" });
  else finish(index, {});
}
export const copySaves = () => settleSave(true);
export const copyFailsToSave = () => settleSave(false);

/** The request goes out with the flow's one command id. */
export function sendRequest() {
  const index = current();
  if (index < 0 || flows[index]!.stage !== "sending") return;
  if (!flows[index]!.copy) sentWithoutCopy = true;
  if (flows.some((flow, each) => each !== index && flow.stage === "waiting")) sentAtOnce = true;
  update(index, { stage: "waiting" });
}

function answer(applied: boolean, reply: Parameters<typeof rewindReply>[0]) {
  const index = current();
  if (index < 0 || flows[index]!.stage !== "waiting") return;
  const read = rewindReply(reply);
  const keeps = keepsRewindCopy(read);
  if (read === "refused" && keeps) refusedButKept = true;
  finish(index, { applied, copy: flows[index]!.copy && keeps });
}
const replied = { serverDispatchFailed: false } as const;
export const serverRewinds = () =>
  answer(true, { ...replied, succeeded: true, outcomeUnknown: false, definite: false });
export const serverRefuses = () =>
  answer(false, { ...replied, succeeded: false, outcomeUnknown: false, definite: true });
/** The reply was lost after the server applied it, carrying an error yet an unknown outcome. */
export const replyLostAfterRewind = () =>
  answer(true, { ...replied, succeeded: false, outcomeUnknown: true, definite: true });
export const connectionLostBeforeRewind = () =>
  answer(false, { ...replied, succeeded: false, outcomeUnknown: true, definite: false });
/**
 * The server applied it and its dispatch failed after commit. The client classifies a relayed
 * dispatch error as a definite failure, the same as a refusal before commit.
 */
export const serverFailsAfterRewind = () =>
  answer(true, {
    succeeded: false,
    outcomeUnknown: false,
    definite: true,
    serverDispatchFailed: true,
  });

export const nothingIsSentWithoutASavedCopy = () => !sentWithoutCopy;
export const aThreadRewindsOnceAtATime = () => !sentAtOnce;
/** The message leaves the thread only while a saved copy holds it. */
export const aRewoundMessageKeepsItsCopy = () => flows.every((flow) => !flow.applied || flow.copy);
export const aRefusalLeavesNoCopy = () => !refusedButKept;

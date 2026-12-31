// A rewind takes a message out of a thread. Its copy is saved first, the server is asked only once
// the save is done, and the copy goes once the draft holds the message. A second save of the same
// command can fail, and the user can erase the thread at any point. What a failed save takes out
// and what an erasure drops are rewindCopyRules.ts, which createRewindCopies calls on every client.
import { erasedSince, removesAfterFailedSave } from "./rewindCopyRules.ts";

interface Copy {
  readonly commandId: string;
  readonly threadId: string;
}
const copy: Copy = { commandId: "c", threadId: "t" };
const isCopy = (each: Copy) => each.commandId === copy.commandId;

/** The store's copies; at most one save of `c` gets in. */
let copies: Copy[] = [];
let erasures: Array<(each: Copy) => boolean> = [];
/** Erasures counted when the message was prepared, or null before. */
let since: number | null = null;
let saved = false;
let asked = false;
let inDraft = false;
let erased = false;

/** The user rewinds: the message and its files are read, after the erasures are counted. */
export function prepare() {
  // A deleted thread offers nothing to rewind.
  if (since !== null || erased) return;
  since = erasures.length;
}

/** The save completes; a copy whose thread was erased meanwhile is taken out again. */
export function saveLands() {
  if (since === null || saved) return;
  saved = true;
  if (copies.some(isCopy)) return;
  copies = [...copies, copy];
  if (erasedSince(erasures, since, copy)) {
    copies = copies.filter((each) => !isCopy(each));
    saved = false;
    since = null;
  }
}

/** Only a rewind whose copy was saved is sent to the server. */
export function serverRewinds() {
  if (!saved || asked) return;
  asked = true;
}

/** Another save of the same command is rejected by the store, and cleans up as the rule says. */
export function duplicateSaveFails() {
  if (!copies.some(isCopy)) return;
  if (removesAfterFailedSave({ _tag: "RewindCopyExists" }))
    copies = copies.filter((each) => !isCopy(each));
}

/** After the rewind, the draft takes the message, and then the copy goes. */
export function putBack() {
  if (!asked || inDraft || !copies.some(isCopy)) return;
  inDraft = true;
  copies = copies.filter((each) => !isCopy(each));
}

/** The user deletes the thread, with its drafts and copies. */
export function userErasesThread() {
  if (erased) return;
  erased = true;
  const isErased = (each: Copy) => each.threadId === copy.threadId;
  erasures = [...erasures, isErased];
  copies = copies.filter((each) => !isErased(each));
  inDraft = false;
}

/** Once the server was asked, the message is in a copy or the draft, unless the user erased it. */
export const neverLosesARewoundMessage = () => !asked || erased || inDraft || copies.some(isCopy);

/** An erased thread's message never stays behind in a copy. */
export const neverKeepsErasedData = () => !erased || !copies.some(isCopy);

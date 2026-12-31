import { createNativeDraftHistory } from "@t3tools/client-runtime/state/native-draft-versions";
import type { NativeRewindCopy } from "@t3tools/client-runtime/state/rewind-copies";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useSyncExternalStore } from "react";

import { m } from "../../i18n/messages.ts";
import { draftAttachmentsAtom, readDraftAttachments } from "../../state/composerAttachments.ts";
import {
  flushComposerDrafts,
  onComposerDraftsSaved,
  readComposerDraft,
  restoredMessageIsSaved,
} from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { rewindCopies } from "../../state/rewindCopies.ts";
import { restoreHeldMessage } from "./restoreHeldMessage.ts";

/** The host's own rules for which copies a thread shows and what their actions do. */
const history = createNativeDraftHistory(() => Date.now());
/** Copies being put back here, so a second tap does not restore the message twice. */
const puttingBack = new Set<string>();

/**
 * Removes the copy once its message is safe without it: the drafts file holds its words, and the
 * draft has none of its files left, which a thread keeps only in memory, or no longer has it at all.
 * Until then the copy stays, held so it shows no card while the composer has the message.
 */
function settleWhenSaved(copy: NativeRewindCopy) {
  const key = `${copy.environmentId}:${copy.threadId}`;
  const { approvalId } = copy.message;
  let wordsSaved = false;
  const settle = () => {
    wordsSaved ||= restoredMessageIsSaved(key, approvalId);
    const restored = readComposerDraft(key).restoredMessages?.find(
      (entry) => entry.approvalId === approvalId,
    );
    if (restored) {
      if (!wordsSaved) return;
      const present = new Set(readDraftAttachments(key).map(({ id }) => id));
      if (restored.attachmentIds.some((id) => present.has(id))) return;
    }
    stopSaves();
    stopFiles();
    // A draft that lost the message before its words were saved hands it back to the card.
    const done = wordsSaved ? rewindCopies.remove(copy.commandId) : Promise.resolve();
    void done.catch(() => undefined).finally(() => rewindCopies.hold(copy.commandId, false));
  };
  const stopSaves = onComposerDraftsSaved(settle);
  const stopFiles = appAtomRegistry.subscribe(draftAttachmentsAtom(key), settle);
  settle();
}

/**
 * Puts the message of `copy` in its thread's draft, files included from the copy itself. Writes
 * nothing when the copy is gone. Returns why it stays.
 */
export async function putBackRewindCopy(copy: NativeRewindCopy): Promise<string | null> {
  if (puttingBack.has(copy.commandId)) return null;
  puttingBack.add(copy.commandId);
  rewindCopies.hold(copy.commandId, true);
  let settling = false;
  try {
    if (!(await rewindCopies.has(copy.commandId))) return null;
    await restoreHeldMessage(
      { environmentId: copy.environmentId as EnvironmentId, threadId: copy.threadId as ThreadId },
      copy.message,
      copy.files.map((file) => file.base64),
    );
    settling = true;
    settleWhenSaved(copy);
    void flushComposerDrafts();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : m(msg("Could not put the message back."));
  } finally {
    puttingBack.delete(copy.commandId);
    if (!settling) rewindCopies.hold(copy.commandId, false);
  }
}

const subscribe = (listener: () => void) => {
  const stop = rewindCopies.subscribe(listener);
  void rewindCopies.refresh();
  return stop;
};

export interface RewindCard {
  readonly copy: NativeRewindCopy;
  readonly onUse: (() => Promise<string | null>) | undefined;
  readonly onDiscard: () => Promise<string | null>;
}

/** The copies a thread shows as cards, each with what using and discarding it do. */
export function useRewindCards(
  thread: ScopedThreadRef,
  discardFailed: () => string,
): ReadonlyArray<RewindCard> {
  const state = useSyncExternalStore(subscribe, rewindCopies.snapshot);
  return history.rewindCards(state.copies, state.inHand, thread).map((copy) => ({
    copy,
    ...history.rewindActions(
      copy,
      putBackRewindCopy,
      (each) => rewindCopies.remove(each.commandId),
      discardFailed,
    ),
  }));
}

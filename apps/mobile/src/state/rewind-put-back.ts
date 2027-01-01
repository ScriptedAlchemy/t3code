import { ownRewindCopy } from "@t3tools/client-runtime/pluginRuntime/composerDrafts";
import { useAtomValue } from "@effect/atom-react";
import { createNativeDraftHistory } from "@t3tools/client-runtime/state/native-draft-versions";
import type { RewindQuestions } from "@t3tools/client-runtime/state/native-draft-version-partitions";
import type { NativeRewindCopy } from "@t3tools/client-runtime/state/rewind-copies";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { getMessages, msg } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";

import { composerDraftVersions, composerDraftVersionsAtom } from "./composer-draft-versions";
import { restoreHeldMessage } from "./restore-held-message";
import { rewindCopies } from "./rewind-copies";

/** The host's own rules for which copies a thread shows and what their actions do. */
const history = createNativeDraftHistory(() => Date.now());
/** Copies being put back here, so a second tap does not restore the message twice. */
const puttingBack = new Set<string>();

/**
 * Puts the message of `copy` in its thread's draft, files included from the copy itself, and removes
 * the copy once that draft is saved. Writes nothing when the copy is gone. Returns why it stays.
 */
export async function putBackRewindCopy(copy: NativeRewindCopy): Promise<string | null> {
  if (puttingBack.has(copy.commandId)) return null;
  puttingBack.add(copy.commandId);
  rewindCopies.hold(copy.commandId, true);
  try {
    if (!(await rewindCopies.has(copy.commandId))) return null;
    await restoreHeldMessage({
      environmentId: copy.environmentId as EnvironmentId,
      threadId: copy.threadId as ThreadId,
      message: copy.message,
      contents: copy.files.map((file) => file.base64),
    });
    // The draft holds the message now; a removal that fails leaves a card whose use adds nothing.
    await rewindCopies.remove(copy.commandId).catch(() => undefined);
    return null;
  } catch (error) {
    const m = await getMessages();
    return error instanceof Error ? error.message : m(msg("Could not put the message back."));
  } finally {
    puttingBack.delete(copy.commandId);
    rewindCopies.hold(copy.commandId, false);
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

/**
 * The copies a thread shows as cards, each with what using and discarding it do. An environment
 * whose drafts a plugin runs asks that plugin's history; the others use the app's own.
 */
export function useRewindCards(
  thread: ScopedThreadRef,
  discardFailed: () => string,
): ReadonlyArray<RewindCard> {
  const state = useSyncExternalStore(subscribe, rewindCopies.snapshot);
  // Read again whenever the versions go to or from a plugin's page.
  useAtomValue(composerDraftVersionsAtom);
  const plugin = composerDraftVersions()?.rewindOf(thread.environmentId) ?? null;
  const [answered, setAnswered] = useState<{
    readonly plugin: RewindQuestions;
    readonly cards: ReadonlyArray<{ readonly commandId: string; readonly usable: boolean }>;
  } | null>(null);
  const { environmentId, threadId } = thread;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the plugin's page, which answers asynchronously, each time the copies change
  useEffect(() => {
    if (plugin === null) return;
    let current = true;
    void plugin.cards(state.copies, state.inHand, { environmentId, threadId }).then((cards) => {
      // No answer, as from a page that went away, shows nothing rather than another history's cards.
      if (current) setAnswered({ plugin, cards: cards ?? [] });
    });
    return () => {
      current = false;
    };
  }, [plugin, state, environmentId, threadId]);
  if (plugin !== null) {
    const cards = answered?.plugin === plugin ? answered.cards : [];
    return cards.flatMap(({ commandId, usable }) => {
      // A card stands only for one of this thread's copies, whatever command the page named.
      const copy = ownRewindCopy(state.copies, environmentId, { commandId, threadId });
      if (copy === undefined || state.inHand.has(commandId)) return [];
      return [
        {
          copy,
          onUse: usable
            ? async () =>
                plugin.act(
                  "use",
                  copy,
                  (await getMessages())(msg("Could not put the message back.")),
                )
            : undefined,
          onDiscard: () => plugin.act("discard", copy, discardFailed()),
        },
      ];
    });
  }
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

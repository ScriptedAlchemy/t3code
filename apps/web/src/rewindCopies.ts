import type { RestorableHeldMessage } from "@t3tools/client-runtime/thread-policy-approval";
import type { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";
import { create } from "zustand";
import {
  createRewindCopies,
  RewindCopyExistsError,
  type RewindCopiesState,
} from "@t3tools/client-runtime/state/rewind-copies";
import type { ComposerDraftHistory, RewindCopyStore } from "@t3tools/plugin-api/ui";
import { draftHistory, hostDraftHistory } from "./composerDraftHistory";

/**
 * A complete copy of the message a rewind takes out of a thread, saved before the server is asked.
 * It belongs to no draft. Only a refusal of that rewind, a draft saved with the message in it, or
 * the user removes it, so a page can close at any moment without losing the message.
 */
export interface RewindCopy {
  readonly commandId: CommandId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly message: Omit<RestorableHeldMessage, "createdBy">;
  /** The attachments' contents, in the message's order. */
  readonly files: ReadonlyArray<File>;
}

const DATABASE_NAME = "t3code:rewind-copies";

const changes =
  typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(DATABASE_NAME);

type Scope = Pick<RewindCopy, "environmentId" | "threadId">;

type Stored = Pick<ComposerDraftHistory, "inStore">;
const getAll = async (history: Stored) =>
  (await history.inStore<RewindCopy[]>("readonly", (store) => store.getAll())) ?? [];
const eraseIn = (history: Stored, isErased: (copy: RewindCopy) => boolean) =>
  history.inStore("readwrite", (store) => {
    const cursor = store.openCursor();
    cursor.addEventListener("success", () => {
      if (!cursor.result) return;
      if (isErased(cursor.result.value as RewindCopy)) cursor.result.delete();
      cursor.result.continue();
    });
  });
/** A selected plugin's history, where an earlier version of the app may have saved copies. */
const earlier = (): Stored | null => {
  const selected = draftHistory();
  return selected === hostDraftHistory() ? null : selected;
};

/**
 * Web's host store: the host's own database, as on the native clients, whichever draft history is
 * selected. Copies saved before through a plugin's history are still read, used and removed there.
 */
const webStore: RewindCopyStore<RewindCopy> = {
  add: async (copy) => {
    try {
      await hostDraftHistory().inStore("readwrite", (store) => store.add(copy));
    } catch (error) {
      if ((error as { readonly name?: unknown } | null)?.name === "ConstraintError")
        throw new RewindCopyExistsError();
      throw error;
    }
  },
  has: async (commandId) => {
    const count = (history: Stored) =>
      history.inStore("readonly", (store) => store.count(commandId));
    if ((await count(hostDraftHistory())) !== 0) return true;
    const plugin = earlier();
    return plugin !== null && (await count(plugin)) !== 0;
  },
  remove: async (commandId) => {
    await hostDraftHistory().inStore("readwrite", (store) => store.delete(commandId));
    await earlier()?.inStore("readwrite", (store) => store.delete(commandId));
  },
  list: async () => {
    const own = await getAll(hostDraftHistory());
    const plugin = earlier();
    // A plugin's storage that cannot be read hides only its own copies.
    const theirs = plugin === null ? [] : await getAll(plugin).catch(() => []);
    return [
      ...own,
      ...theirs.filter((copy) => !own.some((each) => each.commandId === copy.commandId)),
    ];
  },
  erase: async (isErased) => {
    await eraseIn(hostDraftHistory(), isErased);
    const plugin = earlier();
    if (plugin !== null) await eraseIn(plugin, isErased);
  },
};

const rewindCopies = createRewindCopies(webStore);

export const useRewindCopyStore = create<RewindCopiesState<RewindCopy>>(() => ({
  copies: [],
  inHand: new Set(),
}));
rewindCopies.subscribe(() =>
  useRewindCopyStore.setState({ copies: rewindCopies.snapshot().copies }),
);

export const refreshRewindCopies = (): Promise<void> => rewindCopies.refresh();

/** Taken before a message is prepared, so data erased meanwhile does not come back with it. */
export const rewindCopyErasures = (): number => rewindCopies.erasures();

/** Rejects when no complete copy was saved. `since` is `rewindCopyErasures` from before. */
export async function saveRewindCopy(copy: RewindCopy, since: number): Promise<void> {
  await rewindCopies.save(copy, since);
  hint();
}

/** Whether the copy still exists. Storage that cannot be read counts as yes: a spare beats a loss. */
export const hasRewindCopy = (commandId: CommandId): Promise<boolean> =>
  rewindCopies.has(commandId);

export async function removeRewindCopy(commandId: CommandId): Promise<void> {
  await rewindCopies.remove(commandId);
  hint();
}

/** Removes the copies of a thread or an environment whose data the user erased. */
export async function eraseRewindCopies(isErased: (scope: Scope) => boolean): Promise<void> {
  await rewindCopies.erase(isErased);
  hint();
}

export const eraseThreadRewindCopies = (threadRef: ScopedThreadRef) =>
  eraseRewindCopies(
    (copy) =>
      copy.environmentId === threadRef.environmentId && copy.threadId === threadRef.threadId,
  );

function hint(): void {
  // A hint only, without content. A tab that misses it reads again when it gets the focus.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
  changes?.postMessage(null);
}

export function holdRewindCopy(commandId: CommandId, held: boolean): void {
  useRewindCopyStore.setState(({ inHand }) => {
    const next = new Set(inHand);
    if (held) next.add(commandId);
    else next.delete(commandId);
    return { inHand: next };
  });
}

/** The saved copies, kept up to date while mounted. */
export function useRewindCopies(): ReadonlyArray<RewindCopy> {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to browser storage that other tabs change
  useEffect(() => {
    const refresh = () => void refreshRewindCopies();
    changes?.addEventListener("message", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    refresh();
    return () => {
      changes?.removeEventListener("message", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, []);
  return useRewindCopyStore((state) => state.copies);
}

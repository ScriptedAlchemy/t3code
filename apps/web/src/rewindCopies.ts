import type { RestorableHeldMessage } from "@t3tools/client-runtime/thread-policy-approval";
import type { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";
import { create } from "zustand";
import { draftHistory } from "./composerDraftVersions";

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
const STORE_NAME = "copies";
let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.addEventListener("upgradeneeded", () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: "commandId" });
    });
    request.addEventListener("success", () => {
      const db = request.result;
      const forget = () => (database = undefined);
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", () => {
        forget();
        db.close();
      });
      resolve(db);
    });
    request.addEventListener("error", () => reject(request.error));
    request.addEventListener("blocked", () =>
      reject(new Error("Storage is in use by another tab.")),
    );
  });
  database = opening;
  // The next use tries again, because the user may have allowed site data since.
  opening.catch(() => (database = undefined));
  return opening;
}

/** Longer than saving a message with large files takes. */
const ANSWER_TIMEOUT_MS = 10_000;

/**
 * Resolves once the transaction is complete, not when its request succeeds. Rejects when storage
 * does not answer in time, though what was asked can still happen later.
 */
async function inStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
): Promise<A | undefined> {
  const provider = draftHistory();
  if (provider) return provider.inStore(mode, use);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Storage did not answer.")), ANSWER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([runInStore(mode, use), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function runInStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
): Promise<A | undefined> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode, { durability: "strict" });
    const request = use(transaction.objectStore(STORE_NAME));
    transaction.addEventListener("complete", () => resolve(request?.result));
    transaction.addEventListener("abort", () => reject(transaction.error));
  });
}

const changes =
  typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(DATABASE_NAME);

export const useRewindCopyStore = create<{
  readonly copies: ReadonlyArray<RewindCopy>;
  /** Copies whose message this page is still rewinding, or has in a draft that is not saved yet. */
  readonly inHand: ReadonlySet<CommandId>;
}>(() => ({ copies: [], inHand: new Set() }));

let latestRead = 0;
export async function refreshRewindCopies(): Promise<void> {
  const read = (latestRead += 1);
  try {
    const copies = await inStore<RewindCopy[]>("readonly", (store) => store.getAll());
    if (read === latestRead) useRewindCopyStore.setState({ copies: copies ?? [] });
  } catch {
    // Storage that cannot be read has nothing to show; the next change or focus tries again.
  }
}

type Scope = Pick<RewindCopy, "environmentId" | "threadId">;
const erasures: Array<(scope: Scope) => boolean> = [];
/** Taken before a message is prepared, so data erased meanwhile does not come back with it. */
export const rewindCopyErasures = () => erasures.length;

/** Rejects when no complete copy was saved. `since` is `rewindCopyErasures` from before. */
export async function saveRewindCopy(copy: RewindCopy, since: number): Promise<void> {
  try {
    await inStore("readwrite", (store) => store.add(copy));
  } catch (error) {
    // A late save must not leave a copy of a message that was never rewound.
    void removeRewindCopy(copy.commandId).catch(() => undefined);
    throw error;
  }
  if (erasures.slice(since).some((isErased) => isErased(copy))) {
    await removeRewindCopy(copy.commandId);
    throw new Error("The data of this thread was removed while its message was being saved.");
  }
  changed();
}

/** Whether the copy still exists. Storage that cannot be read counts as yes: a spare beats a loss. */
export async function hasRewindCopy(commandId: CommandId): Promise<boolean> {
  try {
    return (await inStore("readonly", (store) => store.count(commandId))) !== 0;
  } catch {
    return true;
  }
}

export async function removeRewindCopy(commandId: CommandId): Promise<void> {
  await inStore("readwrite", (store) => store.delete(commandId));
  changed();
}

/** Removes the copies of a thread or an environment whose data the user erased. */
export async function eraseRewindCopies(isErased: (scope: Scope) => boolean): Promise<void> {
  erasures.push(isErased);
  await inStore("readwrite", (store) => {
    const cursor = store.openCursor();
    cursor.addEventListener("success", () => {
      if (!cursor.result) return;
      if (isErased(cursor.result.value as RewindCopy)) cursor.result.delete();
      cursor.result.continue();
    });
  });
  changed();
}

export const eraseThreadRewindCopies = (threadRef: ScopedThreadRef) =>
  eraseRewindCopies(
    (copy) =>
      copy.environmentId === threadRef.environmentId && copy.threadId === threadRef.threadId,
  );

function changed(): void {
  // A hint only, without content. A tab that misses it reads again when it gets the focus.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
  changes?.postMessage(null);
  void refreshRewindCopies();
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

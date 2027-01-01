import type { RewindCopyKey, RewindCopyStore } from "@t3tools/plugin-api/ui";
import * as Schema from "effect/Schema";

import type { RestorableHeldMessage } from "../threadPolicyApproval.ts";
import { erasedSince, removesAfterFailedSave } from "./rewindCopyRules.ts";

/**
 * A complete copy of the message a rewind takes out of a thread, saved before the server is asked.
 * It belongs to no draft. Only a refusal of that rewind, a draft saved with the message in it, or
 * the user removes it, so the app can close at any moment without losing the message.
 */
export interface RewindCopy<File> extends RewindCopyKey {
  readonly message: Omit<RestorableHeldMessage, "createdBy">;
  /** The attachments' contents, in the message's order. */
  readonly files: ReadonlyArray<File>;
}

/** An attachment's contents in a native client's rewind copy, kept by the host and not a WebView. */
export interface NativeRewindFile {
  readonly name: string;
  readonly type: string;
  readonly base64: string;
}
export type NativeRewindCopy = RewindCopy<NativeRewindFile>;

/** A save of a command that already has its copy; that copy stays as it was. */
export class RewindCopyExistsError extends Schema.TaggedError<RewindCopyExistsError>()(
  "RewindCopyExists",
  {},
) {
  override get message(): string {
    return "A rewind copy with this command already exists.";
  }
}

export interface RewindCopiesState<Copy> {
  readonly copies: ReadonlyArray<Copy>;
  /** Copies whose message this client is still rewinding, or has in a draft not saved yet. */
  readonly inHand: ReadonlySet<string>;
}

export interface RewindCopies<Copy extends RewindCopyKey> {
  /** Taken before a message is prepared, so data erased meanwhile does not come back with it. */
  erasures(): number;
  /** Rejects when no complete copy was saved; the rewind must then not be asked for. */
  save(copy: Copy, since: number): Promise<void>;
  /** Whether the copy still exists. Storage that cannot be read counts as yes: a spare beats a loss. */
  has(commandId: string): Promise<boolean>;
  remove(commandId: string): Promise<void>;
  /** Removes the copies of the threads or environments whose data the user erased. */
  erase(isErased: (copy: Copy) => boolean): Promise<void>;
  hold(commandId: string, held: boolean): void;
  refresh(): Promise<void>;
  snapshot(): RewindCopiesState<Copy>;
  subscribe(listener: () => void): () => void;
}

/** The rewind copies a client keeps, over the host's store: web's and the native clients' alike. */
export function createRewindCopies<Copy extends RewindCopyKey>(
  store: RewindCopyStore<Copy>,
): RewindCopies<Copy> {
  let state: RewindCopiesState<Copy> = { copies: [], inHand: new Set() };
  const listeners = new Set<() => void>();
  const erasures: Array<(copy: Copy) => boolean> = [];
  let latestRead = 0;
  const publish = (next: RewindCopiesState<Copy>) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const refresh = async () => {
    const read = (latestRead += 1);
    try {
      const copies = await store.list();
      if (read === latestRead) publish({ ...state, copies });
    } catch {
      // Storage that cannot be read has nothing to show; the next change tries again.
    }
  };
  const changed = () => void refresh();
  return {
    erasures: () => erasures.length,
    async save(copy, since) {
      try {
        await store.add(copy);
      } catch (error) {
        if (removesAfterFailedSave(error)) void store.remove(copy.commandId).catch(() => undefined);
        throw error;
      }
      if (erasedSince(erasures, since, copy)) {
        await store.remove(copy.commandId);
        changed();
        throw new Error("The data of this thread was removed while its message was being saved.");
      }
      changed();
    },
    async has(commandId) {
      try {
        return await store.has(commandId);
      } catch {
        return true;
      }
    },
    async remove(commandId) {
      await store.remove(commandId);
      changed();
    },
    async erase(isErased) {
      erasures.push(isErased);
      await store.erase(isErased);
      changed();
    },
    hold(commandId, held) {
      const inHand = new Set(state.inHand);
      if (held) inHand.add(commandId);
      else inHand.delete(commandId);
      publish({ ...state, inHand });
    },
    refresh,
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** One text document that the host replaces whole and atomically, never leaving half a write. */
export interface RewindCopyDocument {
  read(): Promise<string | undefined>;
  write(text: string): Promise<void>;
}

const isCopyList = (value: unknown): value is ReadonlyArray<RewindCopyKey> =>
  Array.isArray(value) &&
  value.every(
    (copy) =>
      typeof copy === "object" &&
      copy !== null &&
      typeof (copy as RewindCopyKey).commandId === "string" &&
      typeof (copy as RewindCopyKey).environmentId === "string" &&
      typeof (copy as RewindCopyKey).threadId === "string",
  );

/**
 * A native client's store of rewind copies in one document of its own storage, files included.
 * Rewinds are rare and their copies short-lived, so the whole set is rewritten on each change, and
 * a change is kept only once that write is done. A document it cannot read is left alone.
 */
export function createDocumentRewindCopyStore<Copy extends RewindCopyKey>(
  document: RewindCopyDocument,
): RewindCopyStore<Copy> {
  let saved: ReadonlyArray<Copy> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <A>(operation: () => Promise<A>): Promise<A> => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => undefined);
    return result;
  };
  const load = async (): Promise<ReadonlyArray<Copy>> => {
    if (saved) return saved;
    const text = await document.read();
    if (text === undefined) return (saved = []);
    const parsed = (JSON.parse(text) as { readonly copies?: unknown }).copies;
    if (!isCopyList(parsed)) throw new Error("The saved rewind copies cannot be read.");
    return (saved = parsed as ReadonlyArray<Copy>);
  };
  const replace = async (copies: ReadonlyArray<Copy>) => {
    await document.write(JSON.stringify({ version: 1, copies }));
    saved = copies;
  };
  return {
    add: (copy) =>
      inTurn(async () => {
        const copies = await load();
        if (copies.some(({ commandId }) => commandId === copy.commandId))
          throw new RewindCopyExistsError();
        await replace([...copies, copy]);
      }),
    has: (commandId) =>
      inTurn(async () => (await load()).some((copy) => copy.commandId === commandId)),
    remove: (commandId) =>
      inTurn(async () => {
        const copies = await load();
        const kept = copies.filter((copy) => copy.commandId !== commandId);
        if (kept.length !== copies.length) await replace(kept);
      }),
    list: () => inTurn(load),
    erase: (isErased) =>
      inTurn(async () => {
        const copies = await load();
        const kept = copies.filter((copy) => !isErased(copy));
        if (kept.length !== copies.length) await replace(kept);
      }),
  };
}

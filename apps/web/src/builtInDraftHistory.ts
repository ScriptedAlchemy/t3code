import type { ComposerDraftHistory, DraftVersion } from "@t3tools/plugin-api/ui";

import {
  lineOf,
  nextStep,
  replacedBy,
  versionToOffer,
  visibleDraftVersions,
} from "./composerDraftRules";
import {
  type DraftVersionStorage,
  ERASED_PREFIX,
  newId,
  VERSION_PREFIX,
} from "./composerDraftVersions";

const ROOM_KEY = "t3code:composer-draft-room";
/** A page that slept longer than this may write back what was erased meanwhile. */
const ERASED_MARK_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

function readKeys(storage: DraftVersionStorage, prefix: string): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

/** A stored version never changes, so each is parsed once. */
const caches = new WeakMap<DraftVersionStorage, Map<string, DraftVersion>>();

/** Every stored version, also those that another one replaces. Throws when storage is blocked. */
function readDraftVersions(
  storage: DraftVersionStorage,
  isSentMessage: (value: unknown) => boolean,
): DraftVersion[] {
  const parsed = caches.get(storage);
  const next = new Map<string, DraftVersion>();
  for (const key of readKeys(storage, VERSION_PREFIX)) {
    const known = parsed?.get(key);
    if (known) {
      next.set(key, known);
      continue;
    }
    try {
      const value = JSON.parse(storage.getItem(key) ?? "null") as DraftVersion<object> | null;
      if (!value || !Array.isArray(value.replaces)) continue;
      const { sent, ...content } = value.content as { readonly sent?: unknown };
      // A message whose ids cannot be read is a text like any other.
      next.set(key, sent === undefined || isSentMessage(sent) ? value : { ...value, content });
    } catch {
      // Another page removed it meanwhile, or it is not ours.
    }
  }
  caches.set(storage, next);
  return [...next.values()];
}

/** Throws when the version could not be saved. What it replaces is then still there. */
const saveDraftVersion: ComposerDraftHistory["saveDraftVersion"] = (
  storage,
  isSentMessage,
  input,
) => {
  const versions = readDraftVersions(storage, isSentMessage);
  const { after, id = newId(), startedAt = Date.now(), ...rest } = input;
  const replaces = replacedBy(versions, after, id);
  const newest = Math.max(0, ...versions.map((version) => version.savedAt));
  const version = { ...rest, id, startedAt, replaces, savedAt: Math.max(Date.now(), newest + 1) };
  const text = JSON.stringify(version);
  try {
    storage.setItem(VERSION_PREFIX + id, text);
  } catch (error) {
    // The shared record still has an old draft, so nothing makes room for it.
    if (input.old) throw error;
    // A nearly full storage has room for one of them. Other pages hear of a removal at once, so
    // first see that there is room for the difference. This throws when there is not.
    const old = replaces.map((each) => storage.getItem(VERSION_PREFIX + each) ?? "").join("");
    storage.setItem(ROOM_KEY, "x".repeat(Math.max(0, text.length - old.length + 100)));
    storage.removeItem(ROOM_KEY);
    for (const each of replaces) storage.removeItem(VERSION_PREFIX + each);
    storage.setItem(VERSION_PREFIX + id, text);
  }
  caches.get(storage)?.set(VERSION_PREFIX + id, version);
  for (const each of replaces) storage.removeItem(VERSION_PREFIX + each);
  return version;
};

/** Removes a version. What it replaced goes first, or it would be shown again. */
function removeDraftVersion(
  storage: DraftVersionStorage,
  isSentMessage: (value: unknown) => boolean,
  id: string,
): void {
  for (const each of lineOf(readDraftVersions(storage, isSentMessage), id)) {
    storage.removeItem(VERSION_PREFIX + each);
  }
}

/** Marks what was erased, for pages that sleep and would write their draft back. */
function markDraftsErased(storage: DraftVersionStorage, scope: string): void {
  storage.setItem(ERASED_PREFIX + scope, `${Date.now()}:${newId()}`);
}

/** The mark of each erased scope. A page compares them with those it saw last. */
function readErasedMarks(storage: DraftVersionStorage): Map<string, string> {
  const marks = new Map<string, string>();
  for (const key of readKeys(storage, ERASED_PREFIX)) {
    const mark = storage.getItem(key);
    if (mark === null) continue;
    if (Date.now() - Number.parseInt(mark, 10) > ERASED_MARK_LIFETIME_MS) storage.removeItem(key);
    else marks.set(key.slice(ERASED_PREFIX.length), mark);
  }
  return marks;
}

const importDrafts: ComposerDraftHistory["importDrafts"] = (input) => {
  const { storage, isSentMessage, hash, sessions } = input;
  const kept: Record<string, (typeof input.drafts)[string]> = {};
  for (const [draftKey, content] of Object.entries(input.drafts)) {
    const text = JSON.stringify(content);
    const id = `old-${hash(draftKey)}-${hash(text)}-${text.length}`;
    const versions = readDraftVersions(storage, isSentMessage);
    if (versions.some((version) => version.id === id || version.replaces.includes(id))) continue;
    const session = sessions[draftKey];
    const after = visibleDraftVersions(versions, draftKey).filter((version) => version.old);
    try {
      saveDraftVersion(storage, isSentMessage, {
        id,
        draftKey,
        content,
        old: true,
        ...(session !== undefined && { session }),
        after: after.map((version) => version.id),
      });
    } catch {
      kept[draftKey] = content;
    }
  }
  return kept;
};

/** Says which messages a window is sending. A lock ends with its page, however that ends. */
const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
const lockName = (id: string) => `t3code:saved-send:${id}`;
/** Plain-HTTP LAN origins have no locks; there windows ask each other, and silence is a page gone. */
const channel =
  locks || typeof BroadcastChannel === "undefined"
    ? undefined
    : new BroadcastChannel("t3code:saved-sends");
const CHANNEL_REPLY_MS = 1_000;
type ChannelMessage = { readonly asks: string } | { readonly sending: string };
const post = (message: ChannelMessage) =>
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
  channel?.postMessage(message);

const ownSends = new Set<string>();
channel?.addEventListener("message", ({ data }: MessageEvent<ChannelMessage>) => {
  if ("asks" in data && ownSends.has(data.asks)) post({ sending: data.asks });
});

function isSentElsewhere(id: string): Promise<boolean> {
  if (!channel) return Promise.resolve(false);
  return new Promise((resolve) => {
    const answer = (sending: boolean) => {
      clearTimeout(timer);
      channel.removeEventListener("message", onMessage);
      resolve(sending);
    };
    const onMessage = ({ data }: MessageEvent<ChannelMessage>) => {
      if ("sending" in data && data.sending === id) answer(true);
    };
    const timer = setTimeout(() => answer(false), CHANNEL_REPLY_MS);
    channel.addEventListener("message", onMessage);
    post({ asks: id });
  });
}

/** Resolves once no window is sending the message; rejects when `signal` aborts first. */
async function sendingEnds(id: string, signal: AbortSignal): Promise<void> {
  if (locks) return locks.request(lockName(id), { signal }, () => {});
  while (await isSentElsewhere(id)) {
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, CHANNEL_REPLY_MS));
  }
  signal.throwIfAborted();
}

function beginSend(id: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  ownSends.add(id);
  locks?.request(lockName(id), { mode: "shared" }, () => promise).catch(() => {});
  return () => {
    resolve();
    ownSends.delete(id);
  };
}

const recoverSend: ComposerDraftHistory["recoverSend"] = async (input) => {
  const { signal, settle } = input;
  await input.wait();
  if (signal.aborted || !input.refresh()) return;
  input.watch();
  if (signal.aborted) return;
  const timer = setTimeout(() => settle(false), input.timeout);
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  if (!input.ask) return;
  const arrived = await input.ask();
  clearTimeout(timer);
  if (!signal.aborted) settle(arrived);
};

const REWIND_DATABASE_NAME = "t3code:rewind-copies";
const STORE_NAME = "copies";
let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(REWIND_DATABASE_NAME, 1);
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

/**
 * Keeps drafts where no draft plugin is active: the hosted app loads none, and elsewhere it can be
 * missing, disabled or unavailable. The plugin reads and writes the same records.
 */
export const builtInDraftHistory: ComposerDraftHistory = {
  readDraftVersions,
  saveDraftVersion,
  removeDraftVersion,
  markDraftsErased,
  readErasedMarks,
  visibleDraftVersions,
  nextStep,
  versionToOffer,
  importDrafts,
  beginSend,
  sendingEnds,
  recoverSend,
  rewindCards: (copies, inHand, { environmentId, threadId }) =>
    copies.filter(
      (copy) =>
        copy.environmentId === environmentId &&
        copy.threadId === threadId &&
        !inHand.has(copy.commandId),
    ),
  rewindActions: (copy, putBack, discard, error) => ({
    onUse: putBack && (() => putBack(copy)),
    onDiscard: () => discard(copy).then(() => null, error),
  }),
  inStore,
};

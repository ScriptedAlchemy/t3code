import { createSavedDraftHistory } from "@t3tools/client-runtime/state/saved-drafts";
import type { ComposerDraftHistory } from "@t3tools/plugin-api/ui";

import { getUiComposition, useUiCompositionValue } from "./federation/uiComposition";

const lockName = (id: string) => `t3code:saved-send:${id}`;
const SEND_CHANNEL = "t3code:saved-sends";
const REPLY_MS = 1_000;
const REWIND_STORE = "copies";

function announce(channel: BroadcastChannel, message: { asks: string } | { sending: string }) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel only accepts a message and is scoped to the origin
  channel.postMessage(message);
}

let rewindDatabase: Promise<IDBDatabase> | undefined;

function openRewindDatabase() {
  const opening = indexedDB.open("t3code:rewind-copies", 1);
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  opening.onupgradeneeded = () =>
    opening.result.createObjectStore(REWIND_STORE, { keyPath: "commandId" });
  opening.onerror = () => reject(opening.error);
  opening.onblocked = () => reject(new Error("Storage is in use by another tab."));
  opening.onsuccess = () => {
    const db = opening.result;
    if (rewindDatabase !== promise) return db.close();
    db.onclose = db.onversionchange = () => {
      rewindDatabase = undefined;
      db.close();
    };
    resolve(db);
  };
  void promise.catch(() => {
    rewindDatabase = undefined;
  });
  return promise;
}

const nativeDraftHistory: ComposerDraftHistory = {
  ...createSavedDraftHistory(() => Date.now()),
  beginSend(id) {
    if (navigator.locks) {
      const held = Promise.withResolvers<void>();
      void navigator.locks
        .request(lockName(id), { mode: "shared" }, () => held.promise)
        .catch(() => {});
      return held.resolve;
    }
    // Plain HTTP origins have no Web Locks. Older tabs use this same channel.
    if (typeof BroadcastChannel === "undefined") return () => {};
    const channel = new BroadcastChannel(SEND_CHANNEL);
    channel.onmessage = ({ data }) => {
      if (data?.asks === id) announce(channel, { sending: id });
    };
    return () => channel.close();
  },
  async sendingEnds(id, signal) {
    if (navigator.locks) {
      await navigator.locks.request(lockName(id), { signal }, () => {});
      return;
    }
    signal.throwIfAborted();
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(SEND_CHANNEL);
    const done = Promise.withResolvers<void>();
    const stop = () => done.reject(signal.reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      timer = setTimeout(done.resolve, REPLY_MS);
      announce(channel, { asks: id });
    };
    channel.onmessage = ({ data }) => {
      if (data?.sending !== id) return;
      clearTimeout(timer);
      timer = setTimeout(ask, REPLY_MS);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      ask();
      await done.promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      channel.close();
    }
  },
  async recoverSend({ wait, signal, refresh, watch, timeout, ask, settle }) {
    await wait();
    if (signal.aborted || !refresh()) return;
    watch();
    if (signal.aborted) return;
    const timer = setTimeout(() => settle(false), timeout);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    if (ask) {
      const arrived = await ask();
      clearTimeout(timer);
      if (!signal.aborted) settle(arrived);
    }
  },
  async inStore(mode, use) {
    const transaction = async () => {
      const db = await (rewindDatabase ??= openRewindDatabase());
      const tx = db.transaction(REWIND_STORE, mode, { durability: "strict" });
      const request = use(tx.objectStore(REWIND_STORE));
      await new Promise<void>((resolve, reject) => {
        tx.addEventListener("complete", () => resolve());
        tx.addEventListener("abort", () => reject(tx.error));
      });
      return request?.result;
    };
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(new Error("Storage did not answer.")), 10_000);
    try {
      return await Promise.race([transaction(), timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
  },
};

/** The host's own history, whose database keeps the rewind copies whichever history is selected. */
export const hostDraftHistory = (): ComposerDraftHistory => nativeDraftHistory;

export const draftHistory = () =>
  getUiComposition().getSnapshot().draftHistory ?? nativeDraftHistory;

export const useDraftHistory = () =>
  useUiCompositionValue((state) => state.draftHistory) ?? nativeDraftHistory;

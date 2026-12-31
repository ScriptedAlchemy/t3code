import {
  decodePluginRuntimeInbound,
  type PluginRuntimeInbound,
  type PluginRuntimeMethod,
  type PluginRuntimeOutbound,
  type PluginRuntimeParams,
} from "./protocol.ts";
import { unreadableMessageReply } from "./pageHandshake.ts";

/** The `_tag` of a host message, read without trusting the rest of it. */
function tagOf(raw: string): unknown {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null ? (value as { _tag?: unknown })._tag : null;
  } catch {
    return null;
  }
}

/** The runtime page's end of the bridge. `post` delivers to the host; feed host messages to `receive`. */
export function createPluginRuntimeClient(post: (message: PluginRuntimeOutbound) => void) {
  let nextId = 0;
  const pending = new Map<number, (result: unknown) => void>();
  /** Running watches' frame handlers, by request. */
  const feeds = new Map<number, (seq: number, update: unknown) => Promise<void>>();
  const composerListeners = new Set<
    (update: Extract<PluginRuntimeInbound, { _tag: "composerUpdate" }>) => void
  >();
  const updateListeners = new Set<
    (data: Extract<PluginRuntimeInbound, { _tag: "update" }>["data"]) => void
  >();
  const themeListeners = new Set<(theme: "light" | "dark") => void>();
  const settingsListeners = new Set<
    (values: Extract<PluginRuntimeInbound, { _tag: "settings" }>["values"]) => void
  >();
  const collectionListeners = new Set<
    (input: Extract<PluginRuntimeInbound, { _tag: "collection" }>["input"]) => void
  >();
  const latestCollections = new Map<
    string,
    Extract<PluginRuntimeInbound, { _tag: "collection" }>["input"]
  >();
  const sectionListeners = new Set<(height: number) => void>();
  // The page subscribes once it renders, after the host may already have said.
  let sectionHeight: number | null = null;
  const mountListeners = new Set<
    (mount: Extract<PluginRuntimeInbound, { _tag: "mount" }>) => void
  >();
  const browserListeners = new Set<
    (data: Extract<PluginRuntimeInbound, { _tag: "browser" }>["data"]) => void
  >();
  const queryListeners = new Set<
    (query: Extract<PluginRuntimeInbound, { _tag: "query" }>) => void
  >();
  const activityListeners = new Set<
    (snapshot: Extract<PluginRuntimeInbound, { _tag: "activity" }>["snapshot"]) => void
  >();
  return {
    post,
    /** A mounted workspace panel's activity, each time the host's changes. */
    onActivity(
      listener: (snapshot: Extract<PluginRuntimeInbound, { _tag: "activity" }>["snapshot"]) => void,
    ) {
      activityListeners.add(listener);
      return () => void activityListeners.delete(listener);
    },
    /** A search mount's queries, in the order the host sent them. */
    onQuery(listener: (query: Extract<PluginRuntimeInbound, { _tag: "query" }>) => void) {
      queryListeners.add(listener);
      return () => void queryListeners.delete(listener);
    },
    onMount(listener: (mount: Extract<PluginRuntimeInbound, { _tag: "mount" }>) => void) {
      mountListeners.add(listener);
      return () => void mountListeners.delete(listener);
    },
    /** The native draft each time it changes, for a mounted composer part. */
    onComposerUpdate(
      listener: (update: Extract<PluginRuntimeInbound, { _tag: "composerUpdate" }>) => void,
    ) {
      composerListeners.add(listener);
      return () => void composerListeners.delete(listener);
    },
    onUpdate(listener: (data: Extract<PluginRuntimeInbound, { _tag: "update" }>["data"]) => void) {
      updateListeners.add(listener);
      return () => void updateListeners.delete(listener);
    },
    /** What a mounted browser mount's tab now shows and allows. */
    onBrowser(
      listener: (data: Extract<PluginRuntimeInbound, { _tag: "browser" }>["data"]) => void,
    ) {
      browserListeners.add(listener);
      return () => void browserListeners.delete(listener);
    },
    /** The app's appearance whenever it changes after the page mounted. */
    onTheme(listener: (theme: "light" | "dark") => void) {
      themeListeners.add(listener);
      return () => void themeListeners.delete(listener);
    },
    /** What now applies to a mounted settings page's fields, whoever saved them. */
    onSettings(
      listener: (values: Extract<PluginRuntimeInbound, { _tag: "settings" }>["values"]) => void,
    ) {
      settingsListeners.add(listener);
      return () => void settingsListeners.delete(listener);
    },
    onCollection(
      listener: (input: Extract<PluginRuntimeInbound, { _tag: "collection" }>["input"]) => void,
    ) {
      collectionListeners.add(listener);
      // A page that subscribes after the host sent new threads still answers the latest ones.
      for (const input of latestCollections.values()) listener(input);
      return () => void collectionListeners.delete(listener);
    },
    /** The height of the native section a settings section's page keeps room for. */
    onSection(listener: (height: number) => void) {
      sectionListeners.add(listener);
      if (sectionHeight !== null) listener(sectionHeight);
      return () => void sectionListeners.delete(listener);
    },
    /**
     * Resolves with the host's answer, or `{ ok: false, code: "cancelled" }` once aborted. A watch
     * passes `onFeed`: each frame is applied before the host sends the next, and a frame that fails
     * to apply ends the watch with `internal`.
     */
    request<M extends PluginRuntimeMethod>(
      method: M,
      params: PluginRuntimeParams<M>,
      signal?: AbortSignal,
      onFeed?: (update: unknown) => void | Promise<void>,
    ): Promise<unknown> {
      const cancelled = { ok: false, code: "cancelled" } as const;
      if (signal?.aborted) return Promise.resolve(cancelled);
      const id = nextId++;
      return new Promise((resolve) => {
        const stop = (result: unknown) => {
          if (!pending.delete(id)) return;
          feeds.delete(id);
          signal?.removeEventListener("abort", abort);
          post({ _tag: "cancel", id });
          resolve(result);
        };
        const abort = () => stop(cancelled);
        pending.set(id, (result) => {
          feeds.delete(id);
          signal?.removeEventListener("abort", abort);
          resolve(result);
        });
        if (onFeed)
          feeds.set(id, async (seq, update) => {
            try {
              await onFeed(update);
            } catch {
              return stop({ ok: false, code: "internal", retryable: false });
            }
            if (feeds.has(id)) post({ _tag: "feedAck", id, seq });
          });
        signal?.addEventListener("abort", abort, { once: true });
        post({ _tag: "request", id, method, params });
      });
    },
    receive(raw: string) {
      const message = decodePluginRuntimeInbound(raw);
      if (message === null) {
        // A client from another T3 Code version may send a mount this page cannot read. Say so,
        // or the client waits for a page that never renders.
        const reply = unreadableMessageReply(tagOf(raw));
        if (reply !== null) post(reply);
        return;
      }
      if (message._tag === "mount") {
        for (const listener of mountListeners) listener(message);
        return;
      }
      if (message._tag === "section") {
        sectionHeight = message.height;
        for (const listener of sectionListeners) listener(message.height);
        return;
      }
      if (message._tag === "settings") {
        for (const listener of settingsListeners) listener(message.values);
        return;
      }
      if (message._tag === "theme") {
        for (const listener of themeListeners) listener(message.theme);
        return;
      }
      if (message._tag === "collection") {
        latestCollections.set(message.input.channel, message.input);
        for (const listener of collectionListeners) listener(message.input);
        return;
      }
      if (message._tag === "query") {
        for (const listener of queryListeners) listener(message);
        return;
      }
      if (message._tag === "browser") {
        for (const listener of browserListeners) listener(message.data);
        return;
      }
      if (message._tag === "activity") {
        for (const listener of activityListeners) listener(message.snapshot);
        return;
      }
      if (message._tag === "update") {
        for (const listener of updateListeners) listener(message.data);
        return;
      }
      if (message._tag === "feed") {
        void feeds.get(message.id)?.(message.seq, message.update);
        return;
      }
      if (message._tag === "composerUpdate") {
        for (const listener of composerListeners) listener(message);
        return;
      }
      const settle = pending.get(message.id);
      if (!settle) return;
      pending.delete(message.id);
      settle(message.result);
    },
  };
}

export type PluginRuntimeClient = ReturnType<typeof createPluginRuntimeClient>;

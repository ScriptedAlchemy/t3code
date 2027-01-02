import type { ComposerDraftHistory, DraftVersion } from "@t3tools/plugin-api/ui";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A draft this build cannot decode, kept as it was saved. A list, because keys can repeat. */
export const UnreadableSavedDraft = Schema.Struct({
  key: Schema.String,
  draft: Schema.Unknown,
});
export type UnreadableSavedDraft = typeof UnreadableSavedDraft.Type;

/**
 * Decodes saved drafts one by one, so one unreadable draft cannot hide the rest. Unreadable ones
 * are saved apart from `drafts`: their composer looks empty, and its next draft would replace them.
 * Once readable, they come after the draft that took their key, for the caller to merge.
 */
export function readSavedDrafts<Draft>(
  saved: {
    readonly drafts: Readonly<Record<string, unknown>>;
    readonly unreadableDrafts?: ReadonlyArray<UnreadableSavedDraft> | undefined;
  },
  decode: (draft: unknown) => Option.Option<Draft>,
): {
  readonly drafts: ReadonlyArray<readonly [key: string, draft: Draft]>;
  readonly unreadableDrafts: ReadonlyArray<UnreadableSavedDraft>;
} {
  const drafts: Array<readonly [string, Draft]> = [];
  const unreadableDrafts: Array<UnreadableSavedDraft> = [];
  const read = (key: string, draft: unknown) => {
    const decoded = decode(draft);
    if (Option.isSome(decoded)) drafts.push([key, decoded.value]);
    else unreadableDrafts.push({ key, draft });
  };
  for (const key of Object.keys(saved.drafts)) read(key, saved.drafts[key]);
  for (const { key, draft } of saved.unreadableDrafts ?? []) read(key, draft);
  return { drafts, unreadableDrafts };
}

/** Reports the outcome of each draft save. Warns on the first of a run of failures, not on each. */
export function createDraftSaveReporter(warn: () => void): (saved: boolean) => void {
  let failing = false;
  return (saved) => {
    if (!saved && !failing) warn();
    failing = !saved;
  };
}

/** Keeps the current draft's attachments first and adds the ones only the saved draft has. */
export function mergeSavedDraftAttachments<Attachment extends { readonly id: string }>(
  current: ReadonlyArray<Attachment>,
  saved: ReadonlyArray<Attachment>,
): ReadonlyArray<Attachment> {
  const ids = new Set(current.map((attachment) => attachment.id));
  return [...current, ...saved.filter((attachment) => !ids.has(attachment.id))];
}

export type DraftVersionStorage = Parameters<ComposerDraftHistory["readDraftVersions"]>[0];

const VERSION = "t3code:composer-draft:v1:";
const ERASED = "t3code:composer-draft-erased:";
const ERASED_TTL = 30 * 24 * 60 * 60 * 1000;
const SEND_GRACE = 60_000;

export const isDraftVersionStorageKey = (key: string) =>
  key.startsWith(VERSION) || key.startsWith(ERASED);

export const newDraftVersionId = () => crypto.getRandomValues(new Uint32Array(4)).join("-");

function keys(storage: DraftVersionStorage, prefix: string) {
  return Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(
    (key): key is string => key !== null && key.startsWith(prefix),
  );
}

// Immutable records can contain large images. Reuse each parse while its key still exists.
const versions = new WeakMap<DraftVersionStorage, Map<string, DraftVersion>>();

function readVersions(storage: DraftVersionStorage, isSentMessage: (value: unknown) => boolean) {
  const previous = versions.get(storage);
  const current = new Map<string, DraftVersion>();
  for (const key of keys(storage, VERSION)) {
    const id = key.slice(VERSION.length);
    const cached = previous?.get(id);
    if (cached) {
      current.set(id, cached);
      continue;
    }
    const raw = storage.getItem(key);
    if (!raw) continue;
    try {
      const version = JSON.parse(raw) as DraftVersion<{ sent?: unknown }>;
      if (
        version?.id !== id ||
        !Number.isFinite(version.savedAt) ||
        !Array.isArray(version.replaces) ||
        version.content == null
      )
        continue;
      if (version.content.sent !== undefined && !isSentMessage(version.content.sent)) {
        const { sent: _, ...content } = version.content;
        current.set(id, { ...version, content });
      } else current.set(id, version);
    } catch {
      // Leave unreadable entries in storage for a client that can read them.
    }
  }
  versions.set(storage, current);
  return current;
}

export function createSavedDraftHistory(now: () => number) {
  const history: Omit<
    ComposerDraftHistory,
    "beginSend" | "sendingEnds" | "recoverSend" | "inStore"
  > = {
    readDraftVersions(storage, validate) {
      return [...readVersions(storage, validate).values()];
    },
    saveDraftVersion(storage, validate, input) {
      let savedAt = now();
      const { id = newDraftVersionId(), startedAt = savedAt, after, ...draft } = input;
      const current = readVersions(storage, validate);
      const replaced = new Set<string>();
      for (const parent of after) {
        for (const ancestor of current.get(parent)?.replaces ?? []) {
          if (current.has(ancestor)) replaced.add(ancestor);
        }
        replaced.add(parent);
      }
      replaced.delete(id);
      for (const version of current.values()) savedAt = Math.max(savedAt, version.savedAt + 1);
      const version = { ...draft, id, startedAt, replaces: [...replaced], savedAt };
      storage.setItem(VERSION + id, JSON.stringify(version));
      for (const previous of replaced) storage.removeItem(VERSION + previous);
      current.set(id, version);
      return version;
    },
    removeDraftVersion(storage, validate, id) {
      const current = readVersions(storage, validate);
      const version = current.get(id);
      if (!version) return;
      for (const ancestor of version.replaces) {
        if (current.has(ancestor)) storage.removeItem(VERSION + ancestor);
      }
      storage.removeItem(VERSION + id);
    },
    markDraftsErased(storage, scope) {
      storage.setItem(ERASED + scope, `${now()}:${newDraftVersionId()}`);
    },
    readErasedMarks(storage) {
      const marks = new Map<string, string>();
      const expiresBefore = now() - ERASED_TTL;
      for (const key of keys(storage, ERASED)) {
        const value = storage.getItem(key);
        if (value === null) continue;
        if (Number.parseInt(value, 10) < expiresBefore) storage.removeItem(key);
        else marks.set(key.slice(ERASED.length), value);
      }
      return marks;
    },
    visibleDraftVersions(versions, draftKey) {
      const drafts = versions.filter((item) => item.draftKey === draftKey);
      const hidden = new Set(drafts.flatMap((item) => item.replaces));
      return drafts
        .filter((item) => !hidden.has(item.id))
        .sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? 1 : -1));
    },
    nextStep({ shown, visible, content, written }) {
      if (written(content) !== written(shown.content)) {
        return { type: content === undefined ? "remove" : "save" };
      }
      const own = visible.find((item) => item.id === shown.id);
      if (content !== undefined && own) {
        return {
          type: JSON.stringify(content) === JSON.stringify(shown.content) ? "none" : "save",
        };
      }
      const next = visible.find(
        (item) => !item.sending && shown.id !== null && item.replaces.includes(shown.id),
      );
      if (next || content !== undefined) return { type: "show", version: next };
      const version =
        (shown.emptiedAt === undefined ? own : undefined) ??
        visible.find((item) => !item.sending && item.startedAt > (shown.emptiedAt ?? 0));
      return version ? { type: "show", version } : { type: "none" };
    },
    versionToOffer(visible, shownId, now) {
      return visible.find(
        (item) => item.id !== shownId && (!item.sending || item.savedAt <= now - SEND_GRACE),
      );
    },
    importDrafts({ drafts, storage, sessions, hash, isSentMessage }) {
      const kept = { ...drafts };
      for (const [draftKey, content] of Object.entries(drafts)) {
        const json = JSON.stringify(content);
        const id = `old-${hash(draftKey)}-${hash(json)}-${json.length}`;
        const current = history.readDraftVersions(storage, isSentMessage);
        if (!current.some((item) => item.id === id || item.replaces.includes(id))) {
          const after = history
            .visibleDraftVersions(current, draftKey)
            .filter((item) => item.old)
            .map((item) => item.id);
          try {
            history.saveDraftVersion(storage, isSentMessage, {
              draftKey,
              id,
              after,
              content,
              old: true,
              session: sessions[draftKey],
            });
          } catch {
            continue;
          }
        }
        delete kept[draftKey];
      }
      return kept;
    },
    rewindCards(copies, inHand, thread) {
      return copies.filter(
        ({ commandId, threadId, environmentId }) =>
          threadId === thread.threadId &&
          environmentId === thread.environmentId &&
          !inHand.has(commandId),
      );
    },
    rewindActions(copy, putBack, discard, error) {
      return {
        onUse: putBack && (() => putBack(copy)),
        onDiscard: () => discard(copy).then(() => null, error),
      };
    },
  };
  return history;
}

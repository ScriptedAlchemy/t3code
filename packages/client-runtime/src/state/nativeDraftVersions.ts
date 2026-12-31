import type { ComposerDraftHistory, DraftVersion } from "@t3tools/plugin-api/ui";

import {
  createDraftVersionSync,
  type DraftVersionContent,
  type DraftVersionState,
} from "./draftVersionSync.ts";
import { hiddenVersionAttachments } from "./draftVersionRules.ts";
import { createSavedDraftHistory, type DraftVersionStorage } from "./savedDrafts.ts";

/** Where a native client keeps which version each composer shows, beside the versions. */
const SHOWN_KEY = "t3code:composer-drafts-shown";
/** Typing within this long keeps a newer version from replacing the composer. */
const IN_USE_MS = 1_000;

export type NativeDraftVersion<Content> = DraftVersion<Content, never>;
export type { ComposerDraftHistory };

/**
 * The host's own draft history on a native client: web's saved-draft history, with the send
 * hooks left to the client's outbox, which already holds, recovers and undoes each send.
 */
export function createNativeDraftHistory(now: () => number): ComposerDraftHistory {
  return {
    ...createSavedDraftHistory(now),
    beginSend: () => () => {},
    sendingEnds: async () => {},
    recoverSend: async () => {},
    inStore: async () => undefined,
  };
}

/**
 * The attachments of a storage's versions that no composer shows. The client keeps their files, as
 * web keeps an upload another version still uses.
 */
export function hiddenAttachmentsIn<Attachment>(
  storage: DraftVersionStorage,
  history: ComposerDraftHistory,
): ReadonlyArray<Attachment> {
  return hiddenVersionAttachments<Attachment>(
    history.readDraftVersions(storage, () => false),
    JSON.parse(storage.getItem(SHOWN_KEY) ?? "{}") as Record<string, unknown>,
  );
}

/**
 * Web's draft-version engine for a one-process native client. Its own draft store stays what each
 * composer shows; every draft is also kept as versions through the active history, as on web.
 * Sends stay in the client's outbox, so a sent draft is cleared and its version removed.
 */
export function createNativeDraftVersions<Draft, Content extends DraftVersionContent>(input: {
  readonly storage: DraftVersionStorage;
  readonly history: () => ComposerDraftHistory;
  /** The draft as a version's content, or undefined when the composer is empty. */
  readonly contentOf: (draft: Draft) => Content | undefined;
  readonly readDrafts: () => Readonly<Record<string, Draft>>;
  /** Puts a version's content in a composer, or empties it. False when the content is unreadable. */
  readonly applyVersion: (key: string, content: unknown) => boolean;
  readonly belongsToEnvironment: (key: string, environmentId: string) => boolean;
  readonly now: () => number;
  readonly defer: (run: () => void) => () => void;
  readonly publish: (state: DraftVersionState<NativeDraftVersion<Content>>) => void;
}) {
  let lastEditAt = Number.NEGATIVE_INFINITY;
  const readContents = (): Readonly<Record<string, Content>> =>
    Object.fromEntries(
      Object.entries(input.readDrafts()).flatMap(([key, draft]) => {
        const content = input.contentOf(draft);
        return content === undefined ? [] : [[key, content] as const];
      }),
    );
  const sync = createDraftVersionSync<Content, never>({
    storage: input.storage,
    history: input.history,
    // Native sends stay in the outbox; no version here is a sent message.
    isSentMessage: () => false,
    shownVersions: {
      read: () => {
        const raw = input.storage.getItem(SHOWN_KEY);
        return raw === null ? {} : (JSON.parse(raw) as Readonly<Record<string, string | number>>);
      },
      write: (shown) => input.storage.setItem(SHOWN_KEY, JSON.stringify(shown)),
    },
    isComposerInUse: () => input.now() - lastEditAt < IN_USE_MS,
    now: input.now,
    defer: input.defer,
    publish: input.publish,
    readContents,
    readSessions: () => ({}),
    // The native draft file is the shared record; it never holds content a version replaces.
    readOldContents: () => ({}),
    dropOldContents: () => {},
    readSends: () => new Map(),
    readSent: (key) => readContents()[key]!,
    adoptSent: () => {},
    forgetSent: () => {},
    // Native attachments are files of this app, kept while any version names them.
    hasLocalAttachments: () => false,
    belongsToEnvironment: input.belongsToEnvironment,
    show: (key, version) => {
      input.applyVersion(key, version?.content);
      return false;
    },
  });
  return {
    /** Opens what the storage holds; each existing draft becomes a version on the first open. */
    open: () => sync.open({}),
    sync: () => {
      sync.sync();
    },
    /** The user changed a draft; a version from elsewhere waits until they pause. */
    edited: () => {
      lastEditAt = input.now();
    },
    showOther: sync.showOther,
    discard: sync.discard,
    erase: (keys: ReadonlyArray<string>, environmentId?: string) =>
      sync.erase(keys, environmentId as never),
    hiddenAttachments: (): ReadonlyArray<Content["attachments"][number]> =>
      hiddenAttachmentsIn(input.storage, input.history()),
  };
}

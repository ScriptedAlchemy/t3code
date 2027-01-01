/**
 * Unsent drafts, saved so that no page can overwrite what another one saved. Every save writes a
 * version under a key of its own, which names the versions it replaces, and then removes exactly
 * those. A version that is named by another is not shown, so a page that dies in between leaves
 * nothing to see. Versions never change, and pages have no identity.
 */
export interface DraftVersion<Content = unknown, Session = unknown> {
  readonly id: string;
  readonly draftKey: string;
  readonly savedAt: number;
  /** The version before this one, and every older one that still existed when this was saved. */
  readonly replaces: ReadonlyArray<string>;
  /** When the first version of this text was saved. Versions that went apart still share it. */
  readonly startedAt: number;
  readonly content: Content;
  /** The new thread the draft is for, which the shared record can lose. */
  readonly session?: Session;
  /** A message on its way. Pages of an older version of the app hide it for a while. */
  readonly sending?: true;
  /** Written by a page that still runs the version of the app before this format. */
  readonly old?: true;
}
/** What a page shows of a draft. */
export interface ShownDraft<Content> {
  /** Stays when that version is gone, to find the one that continues it. Null after a send here. */
  readonly id: string | null;
  /** As last loaded or saved here. */
  readonly content?: Content | undefined;
  readonly startedAt?: number | undefined;
  /** The version this page sent or cleared. What it writes next takes that one's place. */
  readonly after?: string | null;
  /** When the composer was emptied. Texts from before wait on their card, and do not fill it. */
  readonly emptiedAt?: number;
}
export type DraftStep<V> =
  | {
      readonly type: "none" | "save" | "remove";
    }
  | {
      readonly type: "show";
      readonly version: V | undefined;
    };
type DraftVersionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
/** The active provider must read and write the existing v1 records. Older tabs and the
 * host may use the same storage concurrently. Each decision is synchronous
 * except for delivery reconciliation and IndexedDB transactions. */
export interface ComposerDraftHistory {
  readDraftVersions(
    storage: DraftVersionStorage,
    isSentMessage: (value: unknown) => boolean,
  ): DraftVersion[];
  saveDraftVersion(
    storage: DraftVersionStorage,
    isSentMessage: (value: unknown) => boolean,
    input: Omit<DraftVersion, "id" | "savedAt" | "replaces" | "startedAt"> & {
      readonly id?: string;
      readonly startedAt?: number | undefined;
      /** The versions this one takes the place of. */
      readonly after: ReadonlyArray<string>;
    },
  ): DraftVersion;
  removeDraftVersion(
    storage: DraftVersionStorage,
    isSentMessage: (value: unknown) => boolean,
    id: string,
  ): void;
  markDraftsErased(storage: DraftVersionStorage, scope: string): void;
  readErasedMarks(storage: DraftVersionStorage): Map<string, string>;

  visibleDraftVersions<V extends DraftVersion>(versions: ReadonlyArray<V>, draftKey: string): V[];
  nextStep<Content, V extends DraftVersion<Content>>(input: {
    readonly shown: ShownDraft<Content>;
    /** What the page has now. */
    readonly content: Content | undefined;
    readonly visible: ReadonlyArray<V>;
    /** What the user wrote or attached, to compare. */
    readonly written: (content: Content | undefined) => string;
  }): DraftStep<V>;
  versionToOffer<V extends DraftVersion>(
    visible: ReadonlyArray<V>,
    shownId: string | null | undefined,
    now: number,
  ): V | undefined;
  importDrafts<Content>(input: {
    readonly storage: DraftVersionStorage;
    readonly isSentMessage: (value: unknown) => boolean;
    readonly hash: (value: string) => number;
    readonly drafts: Readonly<Record<string, Content>>;
    readonly sessions: Readonly<Record<string, unknown>>;
  }): Readonly<Record<string, Content>>;
  /** Release through the same provider even when selection changes during a send. */
  beginSend(id: string): () => void;
  sendingEnds(id: string, signal: AbortSignal): Promise<void>;
  recoverSend(input: {
    readonly signal: AbortSignal;
    readonly wait: () => Promise<void>;
    readonly refresh: () => boolean;
    readonly watch: () => void;
    readonly timeout: number;
    readonly ask: (() => Promise<boolean>) | null;
    readonly settle: (arrived: boolean) => void;
  }): Promise<void>;
  rewindCards<
    Id extends string,
    Copy extends {
      readonly commandId: Id;
      readonly environmentId: string;
      readonly threadId: string;
    },
  >(
    copies: readonly Copy[],
    inHand: ReadonlySet<Id>,
    thread: {
      readonly environmentId: string;
      readonly threadId: string;
    },
  ): Copy[];
  rewindActions<Copy>(
    copy: Copy,
    putBack: ((copy: Copy) => Promise<string | null>) | undefined,
    discard: (copy: Copy) => Promise<void>,
    error: () => string,
  ): {
    onUse: (() => Promise<string | null>) | undefined;
    onDiscard: () => Promise<string | null>;
  };

  inStore<A>(
    mode: IDBTransactionMode,
    use: (store: IDBObjectStore) => IDBRequest<A> | void,
  ): Promise<A | undefined>;
}

/** Which saved rewind copy, and the thread its message was taken out of. */
export interface RewindCopyKey {
  readonly commandId: string;
  readonly environmentId: string;
  readonly threadId: string;
}
/**
 * The host's store of rewind copies, kept by the host on every client: a plugin page may live in
 * a WebView that keeps nothing. Each operation touches rewind copies only. `add` resolves once the
 * whole copy, files included, is saved, and rejects when it is not.
 */
export interface RewindCopyStore<Copy extends RewindCopyKey> {
  /** Rejects with an error tagged `RewindCopyExists`, and changes nothing, for a command it has. */
  add(copy: Copy): Promise<void>;
  has(commandId: string): Promise<boolean>;
  remove(commandId: string): Promise<void>;
  list(): Promise<ReadonlyArray<Copy>>;
  /** Removes the copies `isErased` picks, by the thread or environment they came from. */
  erase(isErased: (copy: Copy) => boolean): Promise<void>;
}

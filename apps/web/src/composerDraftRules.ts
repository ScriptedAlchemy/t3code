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
  /** Its message is being sent, and waits for its attachments. */
  readonly sending?: true;
  /** Written by a page that still runs the version of the app before this format. */
  readonly old?: true;
}

/** The versions of a draft a user can see, newest first. */
export function visibleDraftVersions<V extends DraftVersion>(
  versions: ReadonlyArray<V>,
  draftKey: string,
): V[] {
  const own = versions.filter((version) => version.draftKey === draftKey);
  const replaced = new Set(own.flatMap((version) => version.replaces));
  return own
    .filter((version) => !replaced.has(version.id))
    .sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? 1 : -1));
}

/** What a page shows of a draft. */
export interface ShownDraft<Content> {
  /** Stays when that version is gone, to find the one that continues it. Null after a send here. */
  readonly id: string | null;
  /** As last loaded or saved here. */
  readonly content?: Content | undefined;
  readonly startedAt?: number | undefined;
  readonly sending?: boolean;
  /** The version this page sent or cleared. What it writes next takes that one's place. */
  readonly after?: string | null;
  /** When the composer was emptied. Texts from before wait on their card, and do not fill it. */
  readonly emptiedAt?: number;
}

export type DraftStep<V> =
  | { readonly type: "none" | "save" | "remove" }
  | { readonly type: "show"; readonly version: V | undefined };

/**
 * What a page does with a draft: save it, remove it once it is sent or cleared, or show another
 * version when it wakes up. It saves only the user's own change, so a page that slept writes nothing
 * old, and it shows something else only while there is no such change.
 */
export function nextStep<Content, V extends DraftVersion<Content>>(input: {
  readonly shown: ShownDraft<Content>;
  /** What the page has now. */
  readonly content: Content | undefined;
  readonly visible: ReadonlyArray<V>;
  readonly isBeingSent: boolean;
  /** What the user wrote or attached, to compare. */
  readonly written: (content: Content | undefined) => string;
}): DraftStep<V> {
  const { shown, content, visible, isBeingSent, written } = input;
  const isThere = visible.some((version) => version.id === shown.id);
  const isChanged = written(content) !== written(shown.content);
  if (content === undefined && isChanged) return { type: "remove" };
  // An encoded image or a finished upload is saved too, but never brings back what is gone.
  const isCompleted = isThere && JSON.stringify(content) !== JSON.stringify(shown.content);
  if (content && (isChanged || isCompleted || (isBeingSent && !shown.sending)))
    return { type: "save" };
  if (isBeingSent || (content && isThere)) return { type: "none" };
  const next = visible.find(
    (version) => !version.sending && version.replaces.includes(shown.id ?? ""),
  );
  if (next || content) return { type: "show", version: next };
  const version = versionToOpen(visible, shown.emptiedAt ?? shown.id);
  return version ? { type: "show", version } : { type: "none" };
}

/** The version and what it replaced and is still there, in the order to remove them. */
export function lineOf(versions: ReadonlyArray<DraftVersion>, id: string): string[] {
  const replaces = versions.find((version) => version.id === id)?.replaces ?? [];
  return [...replaces, id].filter((each) => versions.some((version) => version.id === each));
}

/**
 * The version for an empty composer: in a reloaded tab its own, else the newest that is not being
 * sent. `own` is the id of that version, or when the composer was emptied, so that a second Enter
 * after a send finds nothing.
 */
export function versionToOpen<V extends DraftVersion>(
  visible: ReadonlyArray<V>,
  own: unknown,
): V | undefined {
  return (
    visible.find(({ id }) => id === own) ??
    visible.find(({ sending, startedAt }) => !sending && !(Number(own) >= startedAt))
  );
}

/** How long a message being sent elsewhere is not offered, so that it does not flash up. */
const SENDING_HIDDEN_MS = 60_000;

/** The version to offer beside the one shown. The next one follows when it is used or discarded. */
export function versionToOffer<V extends DraftVersion>(
  visible: ReadonlyArray<V>,
  shownId: string | null | undefined,
  now: number,
): V | undefined {
  return visible.find(
    ({ id, sending, savedAt }) => id !== shownId && !(sending && now - savedAt < SENDING_HIDDEN_MS),
  );
}

/**
 * What a new version names as replaced: all of the line it continues, so that a crash shows none of
 * it, and the version before it even if that is gone. A page that still shows that one then finds
 * the text of a failed send again.
 */
export function replacedBy(
  versions: ReadonlyArray<DraftVersion>,
  after: ReadonlyArray<string>,
  id: string,
): string[] {
  const line = after.flatMap((each) => [...lineOf(versions, each), each]);
  return [...new Set(line)].filter((each) => each !== id);
}

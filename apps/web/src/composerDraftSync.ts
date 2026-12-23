import { EnvironmentId } from "@t3tools/contracts";
import * as Hash from "effect/Hash";
import { create } from "zustand";

import { isComposerInUse } from "./components/chat/composerInUse";
import {
  type DraftVersion,
  nextStep,
  type ShownDraft,
  versionToOffer,
  visibleDraftVersions,
} from "./composerDraftRules";
import {
  type DraftVersionStorage,
  markDraftsErased,
  readDraftVersions,
  readErasedMarks,
  removeDraftVersion,
  saveDraftVersion,
} from "./composerDraftVersions";
import type {
  PersistedComposerThreadDraftState,
  PersistedDraftThreadState,
} from "./composerDraftStore";

type Content = PersistedComposerThreadDraftState;
type Drafts = Readonly<Record<string, Content>>;
export type SavedDraftVersion = DraftVersion<Content, PersistedDraftThreadState>;

const SHOWN_VERSIONS_KEY = "t3code:composer-drafts-shown";
const environmentScope = (environmentId: string) => `environment:${environmentId}`;

/** What this browser saved for a draft beside what the composer shows. */
export const useDraftVersionStore = create<{
  /** The newest version this page does not show, by draft. */
  readonly offered: Readonly<Record<string, SavedDraftVersion>>;
  /** Drafts the browser has no room for, or does not let this page save. */
  readonly unsaved: ReadonlySet<string>;
  /** The draft that a Send updated instead of sending, and the prompt it has since. */
  readonly refreshed: { readonly key: string; readonly prompt: string } | null;
}>(() => ({ offered: {}, unsaved: new Set(), refreshed: null }));

/** What the user wrote or attached. An image that was encoded or a file that was uploaded is not. */
function writtenDraftText(content: Content | undefined): string {
  if (!content) return "";
  const { restoredMessages: _restoredMessages, attachments, files, ...written } = content;
  return JSON.stringify([written, [...attachments, ...(files ?? [])].map(({ id }) => id)]);
}

/** Keeps the drafts of this page and the versions in the browser's storage in step. */
export function createDraftSync(host: {
  readonly storage: DraftVersionStorage;
  /** The content of this page's drafts. `saved` has the images that are not encoded again yet. */
  readonly readContents: (saved: Drafts) => Drafts;
  readonly readSessions: () => Readonly<Record<string, PersistedDraftThreadState>>;
  /** Old content in the shared record. Throws when it cannot be read. */
  readonly readOldContents: () => Drafts;
  /** Has the shared record written again, without the old content that is a version now. */
  readonly dropOldContents: () => void;
  readonly isBeingSent: (key: string) => boolean;
  /** Whether it has attachments that are only in this page until they are encoded or uploaded. */
  readonly hasLocalAttachments: (key: string) => boolean;
  readonly belongsToEnvironment: (key: string, environmentId: EnvironmentId) => boolean;
  /** Puts content in the composer. True when this page has an upload that the version lacks. */
  readonly show: (key: string, version: SavedDraftVersion | undefined) => boolean;
}) {
  const { storage } = host;
  const shownDrafts = new Map<string, ShownDraft<Content>>();
  /** The id for a draft's next version, when it must be the same in every page. */
  const nextIds = new Map<string, string>();
  /** What was last sent from here, to offer again if that failed after the user typed on. */
  const sentContents = new Map<string, Content | undefined>();
  let seenMarks = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const readVersions = () => readDraftVersions(storage) as SavedDraftVersion[];
  const visibleOf = (key: string) => visibleDraftVersions(readVersions(), key);
  const savedContents = (): Drafts =>
    Object.fromEntries(
      [...shownDrafts].flatMap(([key, { content }]) => (content ? [[key, content]] : [])),
    );
  const readContents = () => host.readContents(savedContents());
  const keysOf = (versions: ReadonlyArray<SavedDraftVersion>) =>
    new Set(versions.map((version) => version.draftKey));

  const setShown = (key: string, shown: ShownDraft<Content>) => {
    shownDrafts.set(key, shown);
    // For a reload of this tab. A duplicated tab gets a copy, and shows the same version.
    try {
      const own = [...shownDrafts].map(([key, { id, emptiedAt }]) => [key, emptiedAt ?? id]);
      sessionStorage.setItem(SHOWN_VERSIONS_KEY, JSON.stringify(Object.fromEntries(own)));
    } catch {
      // Without it a reload shows the newest version.
    }
  };
  /** `after` is what the page writes next takes the place of, unless that version is to stay. */
  const setNothingShown = (key: string, after = shownDrafts.get(key)?.id ?? null) =>
    setShown(key, { id: null, after, emptiedAt: Date.now() });
  const show = (key: string, version: SavedDraftVersion | undefined) => {
    const hasNewUpload = host.show(key, version);
    if (!version) {
      const id = shownDrafts.get(key)?.id ?? null;
      return setShown(key, { id, emptiedAt: Date.now() });
    }
    const { id, startedAt } = version;
    // Compared with what this page would save, unless it still has an upload to add.
    const content = hasNewUpload
      ? version.content
      : host.readContents({ [key]: version.content })[key];
    setShown(key, { id, startedAt, content });
  };

  /**
   * Turns content in the shared record, where pages of an older version of the app keep it, into
   * versions. Returns the drafts that have to stay there because they could not be saved.
   */
  const importOld = (old: Drafts): Drafts => {
    const kept: Record<string, Content> = {};
    const sessions = host.readSessions();
    for (const [draftKey, content] of Object.entries(old)) {
      const text = JSON.stringify(content);
      const id = `old-${Hash.string(draftKey)}-${Hash.string(text)}-${text.length}`;
      const versions = readVersions();
      if (versions.some((version) => version.id === id || version.replaces.includes(id))) continue;
      const session = sessions[draftKey];
      const after = visibleDraftVersions(versions, draftKey).filter((version) => version.old);
      try {
        saveDraftVersion(storage, {
          id,
          draftKey,
          content,
          old: true,
          ...(session && { session }),
          after: after.map((version) => version.id),
        });
      } catch {
        kept[draftKey] = content;
      }
    }
    return kept;
  };

  /** Drops what this page has of drafts that another page erased while this one slept. */
  const forgetErased = () => {
    const marks = readErasedMarks(storage);
    const erased = [...marks].filter(([scope, mark]) => seenMarks.get(scope) !== mark);
    seenMarks = marks;
    if (erased.length === 0) return;
    const prefix = environmentScope("");
    for (const key of new Set([...Object.keys(readContents()), ...shownDrafts.keys()])) {
      const isErased = erased.some(
        ([scope]) =>
          scope === key ||
          (scope.startsWith(prefix) &&
            host.belongsToEnvironment(key, EnvironmentId.make(scope.slice(prefix.length)))),
      );
      if (!isErased) continue;
      // Hearing of the removal before the mark, this page may have saved its text again.
      const id = shownDrafts.get(key)?.id;
      if (id) removeDraftVersion(storage, id);
      host.show(key, undefined);
      shownDrafts.delete(key);
      sentContents.delete(key);
    }
  };

  const versionsToOffer = () => {
    const versions = readVersions();
    const offered: Record<string, SavedDraftVersion> = {};
    for (const key of keysOf(versions)) {
      const visible = visibleDraftVersions(versions, key);
      const version = versionToOffer(visible, shownDrafts.get(key)?.id, Date.now());
      if (version) offered[key] = version;
    }
    return offered;
  };

  /** Saves one draft as a version of its own. */
  const save = (key: string, content: Content) => {
    const shown = shownDrafts.get(key);
    const session = host.readSessions()[key];
    const id = nextIds.get(key);
    const after = shown?.id ?? shown?.after;
    const sending = host.isBeingSent(key);
    const version = saveDraftVersion(storage, {
      draftKey: key,
      content,
      startedAt: shown?.startedAt,
      after: after ? [after] : [],
      ...(id !== undefined && { id }),
      ...(session && { session }),
      ...(sending && { sending }),
    });
    nextIds.delete(key);
    setShown(key, { id: version.id, startedAt: version.startedAt, content, sending });
  };

  /**
   * Saves the drafts this page changed and takes over newer ones for drafts it did not. `sending`
   * is a draft about to be sent, which is updated even while the user types. Returns the old drafts
   * that stay in the shared record and whether `sending` changed, or null without storage.
   */
  function sync(sending?: string): { kept: Drafts; hasUpdated: boolean } | null {
    const unsaved = new Set<string>();
    let hasUpdated = false;
    let old: Drafts;
    let kept: Drafts;
    let versions: SavedDraftVersion[];
    try {
      forgetErased();
      old = host.readOldContents();
      kept = importOld(old);
      versions = readVersions();
    } catch {
      for (const [key, content] of Object.entries(readContents())) {
        if (writtenDraftText(content) !== writtenDraftText(shownDrafts.get(key)?.content))
          unsaved.add(key);
      }
      useDraftVersionStore.setState({ unsaved });
      return null;
    }
    const contents = readContents();
    const isInUse = isComposerInUse();
    for (const key of new Set([
      ...Object.keys(contents),
      ...shownDrafts.keys(),
      ...keysOf(versions),
    ])) {
      const content = contents[key];
      const visible = visibleDraftVersions(versions, key);
      const step = nextStep({
        shown: shownDrafts.get(key) ?? { id: null },
        content,
        visible,
        isBeingSent: host.isBeingSent(key),
        written: writtenDraftText,
      });
      if (step.type === "save") {
        try {
          save(key, content!);
        } catch {
          unsaved.add(key);
          setShown(key, { id: null, startedAt: Date.now(), ...shownDrafts.get(key) });
        }
      } else if (step.type === "remove") {
        const id = shownDrafts.get(key)?.id;
        if (id) removeDraftVersion(storage, id);
        setNothingShown(key);
      } else if (step.type === "show") {
        if (isInUse && key !== sending) {
          clearTimeout(timer);
          timer = setTimeout(() => sync(), 500);
        } else {
          show(key, step.version);
          hasUpdated ||= key === sending;
        }
      }
    }
    useDraftVersionStore.setState({ offered: versionsToOffer(), unsaved });
    if (Object.keys(old).some((key) => !kept[key])) host.dropOldContents();
    return { kept, hasUpdated };
  }

  /** Whether what the composer shows is saved, so that it can show something else. */
  const canLeave = (key: string) => {
    sync();
    if (host.hasLocalAttachments(key) || host.isBeingSent(key)) return "attachments" as const;
    return useDraftVersionStore.getState().unsaved.has(key) ? ("unsaved" as const) : null;
  };

  return {
    sync,
    savedContents,
    /** Shows what is saved: in a reloaded tab its own version, else the newest. */
    open: (loaded: Drafts) => {
      shownDrafts.clear();
      try {
        seenMarks = readErasedMarks(storage);
        const kept = importOld(loaded);
        for (const key of Object.keys(loaded)) if (!kept[key]) host.show(key, undefined);
        const own = JSON.parse(sessionStorage.getItem(SHOWN_VERSIONS_KEY) ?? "{}") as object;
        for (const [key, last] of Object.entries(own)) {
          const isEmptied = typeof last === "number";
          shownDrafts.set(key, isEmptied ? { id: null, emptiedAt: last } : { id: last });
        }
      } catch {
        // Without session storage the page shows the newest versions, without any storage none.
      }
      sync();
    },
    /** Removes the version of a draft that was sent or cleared, unless it is still being sent. */
    clear: (key: string, isNew = false) => {
      const shown = shownDrafts.get(key);
      const content = readContents()[key] ?? shown?.content;
      if (isNew) sentContents.set(key, content);
      // Never saved, so there is nothing to remove. The composer still stays empty from now on.
      if (!content) setNothingShown(key, shown?.after);
      sync();
    },
    /** Removes every page's versions of some drafts, or of an environment's. */
    erase: (keys: ReadonlyArray<string>, environmentId?: EnvironmentId) => {
      sync();
      try {
        const erased = readVersions().filter(
          ({ draftKey, session }) =>
            keys.includes(draftKey) ||
            (environmentId !== undefined &&
              (session?.environmentId === environmentId ||
                host.belongsToEnvironment(draftKey, environmentId))),
        );
        for (const { id } of erased) removeDraftVersion(storage, id);
        for (const key of [...keys, ...keysOf(erased)]) {
          shownDrafts.delete(key);
          sentContents.delete(key);
        }
        const scopes = environmentId ? [environmentScope(environmentId)] : keys;
        for (const scope of new Set(scopes)) markDraftsErased(storage, scope);
        seenMarks = readErasedMarks(storage);
      } catch {
        // Nothing is saved there either.
      }
      sync();
    },
    /** Shows another version. The one shown until now stays, as a version of its own. */
    showOther: (key: string, id: string) => {
      const reason = canLeave(key);
      if (reason) return reason;
      const version = visibleOf(key).find((each) => each.id === id);
      if (version) show(key, version);
      sync();
      return null;
    },
    /** Whether a version with this id is there, or another one took its place. */
    isUsed: (id: string) =>
      readVersions().some((version) => version.id === id || version.replaces.includes(id)),
    /**
     * Empties the composer for text that gets a version `id` of its own, the same in every page.
     * Not when `keepsText` and there is text.
     */
    startOwn: (key: string, id: string, keepsText: boolean) => {
      const reason = canLeave(key);
      if (reason) return reason;
      if (keepsText && readContents()[key]) return "kept" as const;
      host.show(key, undefined);
      setNothingShown(key, null);
      nextIds.set(key, id);
      return null;
    },
    discard: (key: string, id: string) => {
      if (visibleOf(key).some((version) => version.id === id)) removeDraftVersion(storage, id);
      sync();
    },
    /** Offers a message that could not be sent beside what the user typed since. Once. */
    offerSent: (key: string) => {
      sync();
      const content = sentContents.get(key);
      if (!content || !sentContents.delete(key)) return;
      try {
        saveDraftVersion(storage, { draftKey: key, content, after: [] });
      } catch {
        // The notice about the failed message still has its text.
      }
      sync();
    },
    /** Whether a version other than those shown here has this uploaded file. */
    usesUpload: (attachmentId: string) =>
      readVersions().some(
        ({ id, draftKey, content }) =>
          id !== shownDrafts.get(draftKey)?.id &&
          content.files?.some((file) => file.attachmentId === attachmentId),
      ),
  };
}

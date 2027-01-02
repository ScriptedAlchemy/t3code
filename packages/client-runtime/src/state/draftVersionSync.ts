import { type EnvironmentId, type MessageId } from "@t3tools/contracts/baseSchemas";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ComposerDraftHistory, DraftVersion, ShownDraft } from "@t3tools/plugin-api/ui";
import * as Arr from "effect/Array";
import * as Hash from "effect/Hash";

import type { DraftVersionStorage } from "./savedDrafts.ts";

/**
 * What the engine needs of a client's draft content: what was attached or uploaded, and whether the
 * draft is a message on its way. Everything else the user wrote is compared as it is.
 */
export interface DraftVersionContent {
  readonly attachments: ReadonlyArray<{ readonly id: string }>;
  /** An uploaded file has its server attachment id. */
  readonly files?:
    | ReadonlyArray<{ readonly id: string; readonly attachmentId?: string }>
    | undefined;
  readonly restoredMessages?: unknown;
  readonly sent?:
    | {
        readonly deliveries: readonly [{ readonly messageId: MessageId }, ...unknown[]];
        readonly attempt: string;
        readonly runtimeMode: RuntimeMode;
      }
    | undefined;
}

/** What the engine tells the client to show beside its composers. */
export interface DraftVersionState<Version> {
  /** The newest version this page does not show, by draft. */
  readonly offered: Readonly<Record<string, Version>>;
  /** Drafts the device has no room for, or does not let this page save. */
  readonly unsaved: ReadonlySet<string>;
}

const environmentScope = (environmentId: string) => `environment:${environmentId}`;

/**
 * What the user wrote or attached, and as which message. An image that was encoded, a file that was
 * uploaded or a setting is not.
 */
function writtenDraftText(content: DraftVersionContent | undefined): string {
  if (!content) return "";
  const { restoredMessages: _restoredMessages, attachments, files, sent, ...written } = content;
  const messageId = sent?.deliveries[0].messageId;
  return JSON.stringify([
    written,
    messageId,
    [...attachments, ...(files ?? [])].map(({ id }) => id),
  ]);
}

const sentId = <Content extends DraftVersionContent>({ content }: DraftVersion<Content>) =>
  content.sent?.deliveries[0].messageId;

/**
 * The version of each sent message. Two pages that change one at the same moment each save it: the
 * newest counts, with the narrower permission.
 */
function sentVersions<V extends DraftVersion<DraftVersionContent>>(versions: ReadonlyArray<V>) {
  const replaced = new Set(versions.flatMap((version) => version.replaces));
  const sent = new Map<MessageId, V>();
  const oldestFirst = [...versions].sort((a, b) => a.savedAt - b.savedAt || (a.id < b.id ? -1 : 1));
  for (const version of oldestFirst) {
    const id = sentId(version);
    if (!id || replaced.has(version.id)) continue;
    const other = sent.get(id)?.content.sent;
    const own = version.content.sent!;
    const isWider = other && isRuntimeModeAbove(own.runtimeMode, other.runtimeMode);
    const content = { ...version.content, sent: { ...own, runtimeMode: other?.runtimeMode } };
    sent.set(id, isWider ? ({ ...version, content } as V) : version);
  }
  return sent;
}

/** For a pass over every draft, which would otherwise search all versions once per draft. */
const byDraft = <V extends DraftVersion>(versions: ReadonlyArray<V>) =>
  Arr.groupBy(versions, ({ draftKey }) => draftKey);

/**
 * Keeps a client's drafts and the versions in its storage in step: web's draft-version engine, for
 * every client. The client brings its storage, its draft content and sends, and where it keeps
 * which version each composer shows; the active history decides every version.
 */
export function createDraftVersionSync<
  Content extends DraftVersionContent,
  Session extends { readonly environmentId?: string },
>(host: {
  readonly storage: DraftVersionStorage;
  /** The selected plugin's history, or the host's own. Read on every use. */
  readonly history: () => ComposerDraftHistory;
  readonly isSentMessage: (value: unknown) => boolean;
  /** Which version each composer shows, kept for a reload of this page only. */
  readonly shownVersions: {
    readonly read: () => Readonly<Record<string, string | number>>;
    readonly write: (shown: Readonly<Record<string, string | number | null>>) => void;
  };
  /** Whether the user is typing or choosing, so a newer version waits. */
  readonly isComposerInUse: () => boolean;
  /** Runs `run` a little later, for a version that waits while the composer is in use. */
  readonly defer: (run: () => void) => () => void;
  /** The client's clock, for when a composer was emptied or a version started. */
  readonly now: () => number;
  readonly publish: (state: DraftVersionState<DraftVersion<Content, Session>>) => void;
  /** The content of this page's drafts. `saved` has the images that are not encoded again yet. */
  readonly readContents: (
    saved: Readonly<Record<string, Content>>,
  ) => Readonly<Record<string, Content>>;
  readonly readSessions: () => Readonly<Record<string, Session>>;
  /** Old content in the shared record. Throws when it cannot be read. */
  readonly readOldContents: () => Readonly<Record<string, Content>>;
  /** Has the shared record written again, without the old content that is a version now. */
  readonly dropOldContents: () => void;
  /** The sent messages this page knows of, with the draft each belongs to. */
  readonly readSends: () => ReadonlyMap<
    MessageId,
    {
      readonly key: string;
      readonly isShown: boolean;
      readonly hasReturned: boolean;
      readonly runtimeMode: RuntimeMode | null;
      readonly attempt: string;
    }
  >;
  readonly readSent: (key: string, id: MessageId) => Content;
  /** Takes over a sent message, or what another page changed of it. */
  readonly adoptSent: (version: DraftVersion<Content, Session>) => void;
  readonly forgetSent: (id: MessageId) => void;
  /** Whether it has attachments that are only in this page until they are encoded or uploaded. */
  readonly hasLocalAttachments: (key: string) => boolean;
  readonly belongsToEnvironment: (key: string, environmentId: EnvironmentId) => boolean;
  /** Puts content in the composer. True when this page has an upload that the version lacks. */
  readonly show: (key: string, version: DraftVersion<Content, Session> | undefined) => boolean;
}) {
  type Drafts = Readonly<Record<string, Content>>;
  type SavedDraftVersion = DraftVersion<Content, Session>;
  const { storage, isSentMessage } = host;
  const draftHistory = host.history;
  const isComposerInUse = host.isComposerInUse;
  let state: DraftVersionState<SavedDraftVersion> = { offered: {}, unsaved: new Set() };
  const publish = (next: Partial<DraftVersionState<SavedDraftVersion>>) => {
    state = { ...state, ...next };
    host.publish(state);
  };
  const shownDrafts = new Map<string, ShownDraft<Content>>();
  /** The id for a draft's next version, when it must be the same in every page. */
  const nextIds = new Map<string, string>();
  /** The version this page last saw of each sent message. One that could not be saved has none. */
  const knownSent = new Map<MessageId, string>();
  /**
   * The attempts at sending a message that the user changed here. What takes their place is saved a
   * little later. If another page sends the message again, that attempt stays.
   */
  const retired = new Set<string>();
  /** Messages that go back to an empty composer, and whether they do not wait for the user. */
  const returning = new Map<MessageId, boolean>();
  let seenMarks = new Map<string, string>();
  let cancelLater: (() => void) | undefined;

  const readVersions = () =>
    draftHistory().readDraftVersions(storage, isSentMessage) as SavedDraftVersion[];
  const removeVersion = (id: string) =>
    draftHistory().removeDraftVersion(storage, isSentMessage, id);
  /** The versions this page can show: of the sent messages only those that did not arrive. */
  const visibleIn = (
    versions: ReadonlyArray<SavedDraftVersion>,
    key: string,
    sent = sentVersions(versions),
  ) => {
    const visible = draftHistory().visibleDraftVersions(versions, key);
    if (sent.size === 0) return visible;
    const sends = host.readSends();
    return visible.flatMap((version) => {
      const id = sentId(version);
      if (!id) return version;
      const current = sent.get(id);
      if (current?.id !== version.id || !sends.get(id)?.hasReturned) return [];
      const { sending: _sending, ...rest } = current;
      return rest;
    });
  };
  const visibleOf = (key: string) => visibleIn(readVersions(), key);
  /** What a draft's next version takes the place of. */
  const replacedIn = (key: string) => {
    const { id, after } = shownDrafts.get(key) ?? {};
    const last = id ?? after;
    const old = readVersions().filter(
      ({ draftKey, content: { sent } }) => draftKey === key && sent && retired.has(sent.attempt),
    );
    return [...(last ? [last] : []), ...old.map((version) => version.id)];
  };
  const savedContents = (): Drafts =>
    Object.fromEntries(
      [...shownDrafts].flatMap(([key, { content }]) => (content ? [[key, content]] : [])),
    );
  const readContents = () => host.readContents(savedContents());
  const keysOf = (versions: ReadonlyArray<SavedDraftVersion>) =>
    new Set(versions.map((version) => version.draftKey));

  const setShown = (key: string, shown: ShownDraft<Content>) => {
    shownDrafts.set(key, shown);
    // For a reload of this page. A duplicated tab gets a copy, and shows the same version.
    try {
      const own = [...shownDrafts].map(([key, { id, emptiedAt }]) => [key, emptiedAt ?? id]);
      host.shownVersions.write(Object.fromEntries(own));
    } catch {
      // Without it a reload shows the newest version.
    }
  };
  /** `after` is what the page writes next takes the place of, unless that version is to stay. */
  const setNothingShown = (key: string, after = shownDrafts.get(key)?.id ?? null) =>
    setShown(key, { id: null, after, emptiedAt: host.now() });
  const show = (key: string, version: SavedDraftVersion | undefined) => {
    const hasNewUpload = host.show(key, version);
    if (!version) {
      const id = shownDrafts.get(key)?.id ?? null;
      return setShown(key, { id, emptiedAt: host.now() });
    }
    const { id, startedAt } = version;
    // Compared with what this page would save, unless it still has an upload to add.
    const content = hasNewUpload
      ? version.content
      : host.readContents({ [key]: version.content })[key];
    setShown(key, { id, startedAt, content });
  };

  /** A sent message has one version, so this takes the place of any other it has. */
  const versionsOf = (id: MessageId | undefined) =>
    id === undefined ? [] : readVersions().filter((version) => sentId(version) === id);
  const write = (
    key: string,
    content: Content,
    after: ReadonlyArray<string>,
    options: {
      readonly id?: string | undefined;
      readonly startedAt?: number | undefined;
    } = {},
  ) => {
    const old = versionsOf(content.sent?.deliveries[0].messageId);
    const session = host.readSessions()[key];
    return draftHistory().saveDraftVersion(storage, isSentMessage, {
      draftKey: key,
      content,
      startedAt: options.startedAt,
      after: [...after, ...old.map((version) => version.id)],
      ...(options.id !== undefined && { id: options.id }),
      ...(session && { session }),
      ...(content.sent && { sending: true }),
    });
  };
  /** Notes the version a sent message has now, also where the composer shows the message. */
  const setKnown = (id: MessageId, { id: versionId, draftKey }: DraftVersion) => {
    const last = knownSent.get(id);
    knownSent.set(id, versionId);
    const isShown = ([, shown]: [string, ShownDraft<Content>]) => last && shown.id === last;
    for (const [key, shown] of [...shownDrafts].filter(isShown)) {
      shownDrafts.delete(key);
      setShown(draftKey, { ...shown, id: versionId, content: readContents()[draftKey] });
    }
  };

  /** Takes over what other pages did with sent messages, and forgets those that are settled. */
  const followSent = (versions: ReadonlyArray<SavedDraftVersion>) => {
    const sent = sentVersions(versions);
    for (const [id, { isShown }] of host.readSends()) {
      // What is shown leaves the composer like any text that is gone.
      if (sent.has(id) || !knownSent.has(id) || isShown) continue;
      knownSent.delete(id);
      host.forgetSent(id);
    }
    for (const [id, version] of sent) {
      const { attempt, runtimeMode } = version.content.sent!;
      const send = host.readSends().get(id);
      const isKnown = knownSent.get(id) === version.id && send?.runtimeMode === runtimeMode;
      if (retired.has(attempt) || isKnown) continue;
      host.adoptSent(version);
      // Another page sends it again, so what is shown here is gone like any text that was sent.
      if (send && send.attempt !== attempt) knownSent.set(id, version.id);
      else setKnown(id, version);
    }
  };
  /** Saves a sent message again after a change. Not when another page settled it. */
  const saveSent = (id: MessageId) => {
    const key = host.readSends().get(id)?.key;
    try {
      if (key === undefined || (knownSent.has(id) && versionsOf(id).length === 0)) return;
      setKnown(id, write(key, host.readSent(key, id), []));
    } catch {
      // This page still has it, and it still goes out.
    }
  };
  /** Shows the messages that came back, each in an empty composer. Otherwise the card has them. */
  const placeReturned = () => {
    for (const [id, isNow] of returning) {
      if (!knownSent.has(id)) saveSent(id);
      const key = host.readSends().get(id)?.key;
      const isEmpty = key !== undefined && !readContents()[key];
      // Without room for it the card cannot have it, so it waits here for an empty composer.
      if (key !== undefined && !isEmpty && !knownSent.has(id)) continue;
      if (isEmpty) {
        if (!isNow && isComposerInUse()) {
          later();
          continue;
        }
        let saved: SavedDraftVersion | undefined;
        try {
          saved = sentVersions(readVersions()).get(id);
        } catch {
          // As without room for it: this page has the only copy.
        }
        if (saved) show(key, saved);
        else {
          host.show(key, { content: host.readSent(key, id) } as SavedDraftVersion);
          setShown(key, { id: null, startedAt: host.now() });
        }
      }
      returning.delete(id);
    }
  };
  const later = () => {
    cancelLater?.();
    cancelLater = host.defer(() => sync());
  };

  /**
   * Turns content in the shared record, where pages of an older version of the app keep it, into
   * versions. Returns the drafts that have to stay there because they could not be saved.
   */
  const importOld = (drafts: Drafts): Drafts =>
    draftHistory().importDrafts({
      storage,
      isSentMessage,
      hash: Hash.string,
      drafts,
      sessions: host.readSessions(),
    });

  /** Drops what this page has of drafts that another page erased while this one slept. */
  const forgetErased = () => {
    const marks = draftHistory().readErasedMarks(storage);
    const erased = [...marks].filter(([scope, mark]) => seenMarks.get(scope) !== mark);
    seenMarks = marks;
    if (erased.length === 0) return;
    const prefix = environmentScope("");
    for (const key of new Set([...Object.keys(readContents()), ...shownDrafts.keys()])) {
      const isErased = erased.some(
        ([scope]) =>
          scope === key ||
          (scope.startsWith(prefix) &&
            host.belongsToEnvironment(key, scope.slice(prefix.length) as EnvironmentId)),
      );
      if (!isErased) continue;
      // Hearing of the removal before the mark, this page may have saved its text again.
      const id = shownDrafts.get(key)?.id;
      if (id) removeVersion(id);
      host.show(key, undefined);
      shownDrafts.delete(key);
    }
  };

  const versionsToOffer = () => {
    const versions = readVersions();
    const sent = sentVersions(versions);
    const offered: Record<string, SavedDraftVersion> = {};
    for (const [key, own] of Object.entries(byDraft(versions))) {
      const version = draftHistory().versionToOffer(
        visibleIn(own, key, sent),
        shownDrafts.get(key)?.id,
        host.now(),
      );
      if (version) offered[key] = version;
    }
    return offered;
  };

  /** Saves one draft as a version of its own. */
  const save = (key: string, content: Content) => {
    const { startedAt } = shownDrafts.get(key) ?? {};
    const version = write(key, content, replacedIn(key), { id: nextIds.get(key), startedAt });
    nextIds.delete(key);
    if (content.sent) knownSent.set(content.sent.deliveries[0].messageId, version.id);
    setShown(key, { id: version.id, startedAt: version.startedAt, content });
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
      followSent(versions);
    } catch {
      for (const [key, content] of Object.entries(readContents())) {
        if (writtenDraftText(content) !== writtenDraftText(shownDrafts.get(key)?.content))
          unsaved.add(key);
      }
      placeReturned();
      publish({ unsaved });
      return null;
    }
    const contents = readContents();
    const sent = sentVersions(versions);
    const isInUse = isComposerInUse();
    const versionsByDraft = byDraft(versions);
    for (const key of new Set([
      ...Object.keys(contents),
      ...shownDrafts.keys(),
      ...Object.keys(versionsByDraft),
    ])) {
      const content = contents[key];
      const visible = visibleIn(versionsByDraft[key] ?? [], key, sent);
      const step = draftHistory().nextStep({
        shown: shownDrafts.get(key) ?? { id: null },
        content,
        visible,
        written: writtenDraftText,
      });
      if (step.type === "save") {
        try {
          save(key, content!);
        } catch {
          unsaved.add(key);
          setShown(key, { id: null, startedAt: host.now(), ...shownDrafts.get(key) });
        }
      } else if (step.type === "remove") {
        for (const id of replacedIn(key)) removeVersion(id);
        setNothingShown(key);
      } else if (step.type === "show") {
        if (isInUse && key !== sending) later();
        else {
          show(key, step.version);
          hasUpdated ||= key === sending;
        }
      }
    }
    placeReturned();
    if (knownSent.size > 0) followSent(readVersions());
    publish({ offered: versionsToOffer(), unsaved });
    if (Object.keys(old).some((key) => !kept[key])) host.dropOldContents();
    return { kept, hasUpdated };
  }

  /** Removes a sent message that arrived or needs nothing more, for every page. */
  const settleSent = (id: MessageId) => {
    try {
      for (const version of versionsOf(id)) removeVersion(version.id);
    } catch {
      // Then it is asked about again.
    }
    knownSent.delete(id);
    const send = host.readSends().get(id);
    if (send?.isShown) {
      host.show(send.key, undefined);
      setNothingShown(send.key);
    }
    host.forgetSent(id);
    sync();
  };

  /** Whether what the composer shows is saved, so that it can show something else. */
  const canLeave = (key: string) => {
    sync();
    if (host.hasLocalAttachments(key)) return "attachments" as const;
    return state.unsaved.has(key) ? ("unsaved" as const) : null;
  };

  return {
    sync,
    savedContents,
    /** Other saved drafts or sends, including sends that aren't old enough to offer yet. */
    hasOtherSavedWork: (key: string) =>
      draftHistory()
        .visibleDraftVersions(readVersions(), key)
        .some((version) => version.id !== shownDrafts.get(key)?.id),
    /** Shows what is saved: in a reloaded tab its own version, else the newest. */
    open: (loaded: Drafts) => {
      shownDrafts.clear();
      knownSent.clear();
      try {
        seenMarks = draftHistory().readErasedMarks(storage);
        const kept = importOld(loaded);
        for (const key of Object.keys(loaded)) if (!kept[key]) host.show(key, undefined);
        const own = host.shownVersions.read();
        const versions = readVersions();
        for (const [key, last] of Object.entries(own)) {
          // A sent message comes back only once the server was asked about it.
          const isSent = versions.some((version) => version.id === last && sentId(version));
          const emptiedAt = isSent ? host.now() : last;
          const isEmptied = typeof emptiedAt === "number";
          shownDrafts.set(key, isEmptied ? { id: null, emptiedAt } : { id: String(last) });
        }
      } catch {
        // Without session storage the page shows the newest versions, without any storage none.
      }
      sync();
    },
    /** Removes the version of a draft that was cleared, or sent by a command. */
    clear: (key: string) => {
      const shown = shownDrafts.get(key);
      // Never saved, so there is nothing to remove. The composer still stays empty from now on.
      if (!readContents()[key] && !shown?.content) setNothingShown(key, shown?.after);
      sync();
    },
    /**
     * Saves a draft as the message it is sent as, in one write that takes its place. Without room
     * for it the draft goes all the same, or another page could send it too.
     */
    send: (key: string, content: Content) => {
      const id = content.sent!.deliveries[0].messageId;
      let replaced: ReadonlyArray<string> = [];
      try {
        replaced = replacedIn(key);
        knownSent.set(id, write(key, content, replaced).id);
      } catch {
        knownSent.delete(id);
        for (const each of replaced) removeVersion(each);
      }
      nextIds.delete(key);
      setNothingShown(key);
    },
    saveSent,
    /** Whether the browser has the message, so that the card can offer it. */
    hasSent: (id: MessageId) => {
      try {
        return versionsOf(id).length > 0;
      } catch {
        return false;
      }
    },
    /** A message that did not arrive goes back to its composer, or on the card beside other text. */
    returnSent: (id: MessageId, isNow: boolean) => {
      returning.set(id, isNow);
      sync();
    },
    /** The user changed a message that came back to this draft, which makes it a new one. */
    retireSent: (id: MessageId, key: string) => {
      knownSent.delete(id);
      // As it is shown: another page can be sending it again already.
      const attempt = shownDrafts.get(key)?.content?.sent?.attempt;
      if (attempt !== undefined) retired.add(attempt);
    },
    settleSent,
    /** Settles the messages this page no longer has, because their draft was removed. */
    settleRemoved: () => {
      const left = host.readSends();
      for (const id of knownSent.keys()) if (!left.has(id)) settleSent(id);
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
        for (const { id } of erased) removeVersion(id);
        for (const key of [...keys, ...keysOf(erased)]) shownDrafts.delete(key);
        const scopes = environmentId ? [environmentScope(environmentId)] : keys;
        for (const scope of new Set(scopes)) draftHistory().markDraftsErased(storage, scope);
        seenMarks = draftHistory().readErasedMarks(storage);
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
      if (visibleOf(key).some((version) => version.id === id)) removeVersion(id);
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

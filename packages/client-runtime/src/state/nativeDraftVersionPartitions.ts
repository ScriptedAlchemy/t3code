import type { DraftVersionContent } from "./draftVersionSync.ts";
import { createNativeDraftVersionStorage } from "./nativeDraftVersionStorage.ts";
import {
  type ComposerDraftHistory,
  createNativeDraftVersions,
  hiddenAttachmentsIn,
  type NativeDraftVersion,
} from "./nativeDraftVersions.ts";

/** Drafts that belong to no environment yet, such as a new task before its project is picked. */
const LOCAL_PARTITION = "";

/** What one environment's draft versions answer, kept by the app's engine or by a plugin's page. */
/** A rewind copy as a history sees it: the message, without the files the host keeps. */
export interface RewindCardCopy {
  readonly commandId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly message: unknown;
}

/**
 * What an environment's plugin history says about the host's rewind copies. Null cards, or the
 * `failed` text, mean the history did not answer, as when its page went away.
 */
export interface RewindQuestions {
  readonly cards: (
    copies: ReadonlyArray<RewindCardCopy>,
    inHand: ReadonlySet<string>,
    thread: { readonly environmentId: string; readonly threadId: string },
  ) => Promise<ReadonlyArray<{ readonly commandId: string; readonly usable: boolean }> | null>;
  readonly act: (
    kind: "use" | "discard",
    copy: RewindCardCopy,
    failed: string,
  ) => Promise<string | null>;
}

export interface DraftVersionPartition<Content> {
  readonly open: () => void;
  readonly sync: () => void;
  readonly edited: () => void;
  readonly showOther: (key: string, id: string) => void;
  readonly discard: (key: string, id: string) => void;
  readonly erase: (keys: ReadonlyArray<string>) => void;
  /** A message entered the client's outbox; `endSend` when it left, delivered or removed. */
  readonly beginSend: (id: string) => void;
  readonly endSend: (id: string) => void;
  /** Runs the history's recovery for a message the outbox held at start; the outbox still sends. */
  readonly recoverSend: (id: string, timeout: number) => void;
  readonly offered: () => Readonly<Record<string, NativeDraftVersion<Content>>>;
  /** A plugin history's answers about rewind copies; absent for the host's own history. */
  readonly rewind?: RewindQuestions;
}

/**
 * A native client's draft versions, kept apart per environment: each environment's drafts are
 * versioned by that environment's composer.drafts history, as each of its plugin surfaces follows
 * its own selection. A partition runs the app's engine with the host's history, or the driver a
 * selected plugin's page provides. Every partition's storage is saved in one file by the client.
 */
export function createNativeDraftVersionPartitions<
  Draft,
  Content extends DraftVersionContent,
>(input: {
  readonly entries: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Every partition's entries after a write, for the client to save. */
  readonly changed: (entries: Readonly<Record<string, Readonly<Record<string, string>>>>) => void;
  readonly partitionOf: (key: string, draft: Draft) => string;
  readonly nativeHistory: ComposerDraftHistory;
  readonly contentOf: (draft: Draft) => Content | undefined;
  readonly readDrafts: () => Readonly<Record<string, Draft>>;
  readonly applyVersion: (key: string, content: unknown) => boolean;
  readonly now: () => number;
  readonly defer: (run: () => void) => () => void;
  readonly publish: (offered: Readonly<Record<string, NativeDraftVersion<Content>>>) => void;
}) {
  const storages = new Map<string, ReturnType<typeof createNativeDraftVersionStorage>>();
  const partitions = new Map<string, DraftVersionPartition<Content>>();
  const drivers = new Map<string, DraftVersionPartition<Content>>();
  const offered = new Map<string, Readonly<Record<string, NativeDraftVersion<Content>>>>();
  // The outbox messages each environment's history has heard of, replayed to a new driver.
  const sending = new Map<string, Set<string>>();
  // Messages whose recovery started, replayed to a driver while the outbox still holds them.
  const recovering = new Map<string, Map<string, number>>();
  let opened = false;

  const entriesOf = () =>
    Object.fromEntries([...storages].map(([partition, storage]) => [partition, storage.entries()]));
  const storageOf = (partition: string) => {
    let storage = storages.get(partition);
    if (!storage) {
      storage = createNativeDraftVersionStorage({
        entries: input.entries[partition] ?? {},
        changed: () => input.changed(entriesOf()),
      });
      storages.set(partition, storage);
    }
    return storage;
  };
  const draftsIn = (partition: string) =>
    Object.fromEntries(
      Object.entries(input.readDrafts()).filter(
        ([key, draft]) => input.partitionOf(key, draft) === partition,
      ),
    );
  const publish = () =>
    input.publish(
      Object.fromEntries(
        [...offered.values()].flatMap((versions) => Object.entries(versions)),
      ) as Record<string, NativeDraftVersion<Content>>,
    );

  const nativePartition = (partition: string): DraftVersionPartition<Content> => {
    const engine = createNativeDraftVersions<Draft, Content>({
      storage: storageOf(partition),
      history: () => input.nativeHistory,
      contentOf: input.contentOf,
      readDrafts: () => draftsIn(partition),
      applyVersion: input.applyVersion,
      // Partitions split drafts by environment already.
      belongsToEnvironment: () => true,
      now: input.now,
      defer: input.defer,
      publish: (state) => {
        offered.set(partition, state.offered);
        publish();
      },
    });
    const sends = new Map<string, () => void>();
    return {
      open: engine.open,
      sync: engine.sync,
      edited: engine.edited,
      showOther: (key, id) => void engine.showOther(key, id),
      discard: engine.discard,
      erase: (keys) => engine.erase(keys),
      beginSend: (id) => {
        if (!sends.has(id)) sends.set(id, input.nativeHistory.beginSend(id));
      },
      endSend: (id) => {
        sends.get(id)?.();
        sends.delete(id);
      },
      // The host's own history recovers nothing on native: the outbox already does.
      recoverSend: () => {},
      offered: () => offered.get(partition) ?? {},
    };
  };
  const partitionFor = (partition: string) => {
    const driver = drivers.get(partition);
    if (driver) return driver;
    let native = partitions.get(partition);
    if (!native) {
      native = nativePartition(partition);
      partitions.set(partition, native);
      if (opened) native.open();
    }
    return native;
  };
  const known = () =>
    new Set([
      ...storages.keys(),
      ...Object.keys(input.entries),
      ...Object.entries(input.readDrafts()).map(([key, draft]) => input.partitionOf(key, draft)),
    ]);
  const partitionOfKey = (key: string) => {
    const draft = input.readDrafts()[key];
    if (draft !== undefined) return input.partitionOf(key, draft);
    // A cleared draft: the partition whose versions name it.
    for (const partition of known())
      if (Object.prototype.hasOwnProperty.call(offered.get(partition) ?? {}, key)) return partition;
    return LOCAL_PARTITION;
  };

  return {
    /** Opens every partition the storage or the drafts name; each draft becomes a version. */
    open: () => {
      opened = true;
      for (const partition of known()) partitionFor(partition).open();
    },
    sync: () => {
      for (const partition of known()) partitionFor(partition).sync();
    },
    edited: () => {
      for (const partition of known()) partitionFor(partition).edited();
    },
    showOther: (key: string, id: string) => partitionFor(partitionOfKey(key)).showOther(key, id),
    discard: (key: string, id: string) => partitionFor(partitionOfKey(key)).discard(key, id),
    /** Tells an environment's history a message entered or left the outbox. */
    beginSend: (partition: string, id: string) => {
      const ids = sending.get(partition) ?? new Set<string>();
      sending.set(partition, ids.add(id));
      partitionFor(partition).beginSend(id);
    },
    endSend: (partition: string, id: string) => {
      sending.get(partition)?.delete(id);
      recovering.get(partition)?.delete(id);
      partitionFor(partition).endSend(id);
    },
    recoverSend: (partition: string, id: string, timeout: number) => {
      const ids = recovering.get(partition) ?? new Map<string, number>();
      recovering.set(partition, ids.set(id, timeout));
      partitionFor(partition).recoverSend(id, timeout);
    },
    /** Drops an environment's versions with it. */
    erasePartition: (partition: string) => {
      partitions.delete(partition);
      drivers.delete(partition);
      offered.delete(partition);
      storages.delete(partition);
      input.changed(entriesOf());
      publish();
    },
    /** The storage a selected plugin's page reads and writes for this environment. */
    storageOf: (partition: string): ReturnType<typeof createNativeDraftVersionStorage> =>
      storageOf(partition),
    /** An environment's drafts as their versions would hold them; empty composers are absent. */
    contentsIn: (partition: string): Readonly<Record<string, Content>> =>
      Object.fromEntries(
        Object.entries(draftsIn(partition)).flatMap(([key, draft]) => {
          const content = input.contentOf(draft);
          return content === undefined ? [] : [[key, content] as const];
        }),
      ),
    /** The plugin history that answers about an environment's rewind copies; null for the app's. */
    rewindOf: (partition: string): RewindQuestions | null => drivers.get(partition)?.rewind ?? null,
    /**
     * Hands an environment's versions to a selected plugin's page, or back to the app's engine
     * with null. The storage stays the same, so either picks up where the other left.
     */
    setDriver: (partition: string, driver: DraftVersionPartition<Content> | null) => {
      if (driver) drivers.set(partition, driver);
      else drivers.delete(partition);
      partitions.delete(partition);
      offered.delete(partition);
      publish();
      if (!opened) return;
      const next = partitionFor(partition);
      next.open();
      // The history taking over hears of every message the outbox still holds.
      for (const id of sending.get(partition) ?? []) next.beginSend(id);
      for (const [id, timeout] of recovering.get(partition) ?? []) next.recoverSend(id, timeout);
    },
    /** A selected plugin's page tells what it offers for its environment. */
    setOffered: (
      partition: string,
      versions: Readonly<Record<string, NativeDraftVersion<Content>>>,
    ) => {
      offered.set(partition, versions);
      publish();
    },
    /** Puts a version a plugin's page chose in its composer, as the app's engine would. */
    applyVersion: input.applyVersion,
    /** Every partition's attachments that no composer shows, whose files the client keeps. */
    hiddenAttachments: (): ReadonlyArray<Content["attachments"][number]> =>
      [...storages.values()].flatMap((storage) =>
        hiddenAttachmentsIn<Content["attachments"][number]>(storage, input.nativeHistory),
      ),
  };
}

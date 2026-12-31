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
export interface DraftVersionPartition<Content> {
  readonly open: () => void;
  readonly sync: () => void;
  readonly edited: () => void;
  readonly showOther: (key: string, id: string) => void;
  readonly discard: (key: string, id: string) => void;
  readonly erase: (keys: ReadonlyArray<string>) => void;
  readonly offered: () => Readonly<Record<string, NativeDraftVersion<Content>>>;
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
    return {
      open: engine.open,
      sync: engine.sync,
      edited: engine.edited,
      showOther: (key, id) => void engine.showOther(key, id),
      discard: engine.discard,
      erase: (keys) => engine.erase(keys),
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
      if (opened) partitionFor(partition).open();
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

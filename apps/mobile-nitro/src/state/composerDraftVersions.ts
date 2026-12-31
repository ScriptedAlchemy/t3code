import type { DraftVersionContent } from "@t3tools/client-runtime/state/draft-version-sync";
import { createNativeDraftVersionPartitions } from "@t3tools/client-runtime/state/native-draft-version-partitions";
import {
  createNativeDraftHistory,
  type NativeDraftVersion,
} from "@t3tools/client-runtime/state/native-draft-versions";
import { outboxSendChanges } from "@t3tools/client-runtime/pluginRuntime/composerDrafts";
import * as Atom from "effect/reactivity/Atom";

import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import { keepAttachmentFilesOfVersions } from "./attachmentCache.ts";
import { appAtomRegistry } from "./registry.ts";

/** apps/mobile's draft versions: every draft also kept through its environment's draft history. */
const VERSIONS_FILE = "composer-draft-versions.json";
const SAVE_DELAY_MS = 300;

type Version = NativeDraftVersion<DraftVersionContent>;
type Entries = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** By draft, a version the composer could show instead. Native storage never refuses a save. */
export const composerDraftVersionsAtom = Atom.make<Readonly<Record<string, Version>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:composer-draft-versions"),
);

const stringEntries = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(typeof value === "object" && value !== null ? value : {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

/** Each environment's stored versions; an unreadable file only loses alternatives. */
async function readEntries(): Promise<Entries> {
  try {
    const raw = await readDocumentFileMovedFromCache(t3Platform(), VERSIONS_FILE);
    if (raw === undefined) return {};
    const partitions = (JSON.parse(raw) as { readonly partitions?: unknown } | null)?.partitions;
    return Object.fromEntries(
      Object.entries(typeof partitions === "object" && partitions !== null ? partitions : {}).map(
        ([partition, entries]) => [partition, stringEntries(entries)],
      ),
    );
  } catch {
    return {};
  }
}

type Versions = ReturnType<typeof createNativeDraftVersionPartitions<never, DraftVersionContent>>;
let versions: Versions | null = null;
const outboxReady = Promise.withResolvers<{
  readonly beginSend: (environmentId: string, id: string) => void;
  readonly endSend: (environmentId: string, id: string) => void;
  readonly recoverSend: (environmentId: string, id: string, timeout: number) => void;
}>();
/** How long a recovered message's history waits for an answer, as web waits for the server. */
const RECOVER_TIMEOUT_MS = 10_000;
/** The messages the outbox holds now, by id, with their environment. */
let inOutbox = new Map<string, string>();
/** Whether the outbox still holds an environment's message; false once it arrived or the outbox settled it. */
export const outboxHolds = (environmentId: string, id: string) =>
  inOutbox.get(id) === environmentId;
const started = Promise.withResolvers<Versions>();
let timer: ReturnType<typeof setTimeout> | undefined;

/**
 * Starts keeping every draft as versions once the drafts file has been read, apart per
 * environment. Each existing draft becomes a version on the first start.
 */
export async function startComposerDraftVersions<Draft>(store: {
  readonly readDrafts: () => Readonly<Record<string, Draft>>;
  readonly partitionOf: (key: string, draft: Draft) => string;
  readonly contentOf: (draft: Draft) => DraftVersionContent | undefined;
  readonly applyVersion: (key: string, content: unknown) => boolean;
}): Promise<void> {
  if (versions !== null) return;
  const engine = createNativeDraftVersionPartitions<Draft, DraftVersionContent>({
    entries: await readEntries(),
    changed: (entries) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        // A failed write leaves the versions in memory; the next change writes again.
        void t3Platform()
          .writeDocumentFile(VERSIONS_FILE, JSON.stringify({ partitions: entries }))
          .catch(() => undefined);
      }, SAVE_DELAY_MS);
    },
    partitionOf: store.partitionOf,
    nativeHistory: createNativeDraftHistory(() => Date.now()),
    contentOf: store.contentOf,
    readDrafts: store.readDrafts,
    applyVersion: store.applyVersion,
    now: () => Date.now(),
    defer: (run) => {
      const deferred = setTimeout(run, 500);
      return () => clearTimeout(deferred);
    },
    publish: (offered) => appAtomRegistry.set(composerDraftVersionsAtom, offered),
  });
  // The store's draft type stays the store's; callers here only pass keys and versions.
  versions = engine as unknown as Versions;
  keepAttachmentFilesOfVersions(() =>
    engine
      .hiddenAttachments()
      .filter(
        (attachment): attachment is typeof attachment & { readonly path: string } =>
          typeof (attachment as { readonly path?: unknown }).path === "string",
      ),
  );
  engine.open();
  outboxReady.resolve(engine);
  started.resolve(versions);
}

/** The app's draft versions, once the drafts have loaded. */
export const composerDraftVersions = () => versions;
/** Resolves with the app's draft versions once the drafts have loaded. */
export const whenComposerDraftVersions = () => started.promise;

/**
 * Lets each environment's history hear of every message the outbox holds, from when the drafts
 * load. The outbox stays the only sender; it registers itself here, so this module never imports it.
 */
export function followOutboxSends(
  subscribe: (
    listener: (
      messages: ReadonlyArray<{ readonly messageId: string; readonly environmentId: string }>,
    ) => void,
  ) => void,
): void {
  void outboxReady.promise.then((engine) => {
    let first = true;
    subscribe((messages) => {
      const now = new Map(
        messages.map((message) => [message.messageId, message.environmentId] as const),
      );
      const { began, ended } = outboxSendChanges(inOutbox, now);
      inOutbox = now;
      for (const [id, environmentId] of ended) engine.endSend(environmentId, id);
      for (const [id, environmentId] of began) {
        engine.beginSend(environmentId, id);
        // Held since before this start: the history recovers it as a reloaded web page would.
        if (first) engine.recoverSend(environmentId, id, RECOVER_TIMEOUT_MS);
      }
      first = false;
    });
  });
}

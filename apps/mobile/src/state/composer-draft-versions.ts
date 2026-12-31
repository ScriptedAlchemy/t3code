import type { DraftVersionContent } from "@t3tools/client-runtime/state/draft-version-sync";
import { createNativeDraftVersionPartitions } from "@t3tools/client-runtime/state/native-draft-version-partitions";
import {
  createNativeDraftHistory,
  type NativeDraftVersion,
} from "@t3tools/client-runtime/state/native-draft-versions";
import * as Atom from "effect/reactivity/Atom";

import { writeFileAtomically } from "../lib/atomic-file";
import { appAtomRegistry } from "./atom-registry";

const VERSIONS_DIRECTORY = "composer-drafts";
const VERSIONS_FILE = "draft-versions.json";
const SAVE_DEBOUNCE_MS = 200;

type Version = NativeDraftVersion<DraftVersionContent>;
type Entries = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** By draft, a version the composer could show instead. Native storage never refuses a save. */
export const composerDraftVersionsAtom = Atom.make<Readonly<Record<string, Version>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:composer-draft-versions"),
);

async function versionsFile() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, VERSIONS_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, VERSIONS_FILE);
}

const stringEntries = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(typeof value === "object" && value !== null ? value : {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

/** Each environment's stored versions; an unreadable file only loses alternatives. */
async function readEntries(): Promise<Entries> {
  try {
    const file = await versionsFile();
    if (!file.exists) return {};
    const parsed: unknown = JSON.parse(await file.text());
    const partitions = (parsed as { readonly partitions?: unknown } | null)?.partitions;
    return Object.fromEntries(
      Object.entries(typeof partitions === "object" && partitions !== null ? partitions : {}).map(
        ([partition, entries]) => [partition, stringEntries(entries)],
      ),
    );
  } catch (error) {
    console.warn("[composer-draft-versions] could not read saved versions", error);
    return {};
  }
}

type Versions = ReturnType<typeof createNativeDraftVersionPartitions<never, DraftVersionContent>>;
let versions: Versions | null = null;
const started = Promise.withResolvers<Versions>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Starts keeping every draft as versions once the draft file has loaded, apart per environment.
 * Each existing draft becomes a version on the first start, so nothing a composer holds is lost.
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
      if (saveTimer !== null) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        void versionsFile()
          .then((file) => writeFileAtomically(file, JSON.stringify({ partitions: entries })))
          .catch((error: unknown) =>
            console.warn("[composer-draft-versions] could not save versions", error),
          );
      }, SAVE_DEBOUNCE_MS);
    },
    partitionOf: store.partitionOf,
    nativeHistory: createNativeDraftHistory(() => Date.now()),
    contentOf: store.contentOf,
    readDrafts: store.readDrafts,
    applyVersion: store.applyVersion,
    now: () => Date.now(),
    defer: (run) => {
      const timer = setTimeout(run, 500);
      return () => clearTimeout(timer);
    },
    publish: (offered) => appAtomRegistry.set(composerDraftVersionsAtom, offered),
  });
  // The store's draft type stays the store's; callers here only pass keys and versions.
  versions = engine as unknown as Versions;
  engine.open();
  started.resolve(versions);
}

/** The app's draft versions, once the drafts have loaded. */
export const composerDraftVersions = () => versions;
/** Resolves with the app's draft versions once the drafts have loaded. */
export const whenComposerDraftVersions = () => started.promise;

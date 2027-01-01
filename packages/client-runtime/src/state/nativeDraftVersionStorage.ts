import type { DraftVersionStorage } from "./savedDrafts.ts";

/**
 * The draft-version storage of a native client: the synchronous `Storage` web's draft-version
 * engine and every composer.drafts history read and write, held in memory and saved by the client.
 * `changed` runs after each write, for the client to save `entries()` to its own file.
 */
export function createNativeDraftVersionStorage(input: {
  readonly entries: Readonly<Record<string, string>>;
  readonly changed: () => void;
}): DraftVersionStorage & {
  readonly entries: () => Readonly<Record<string, string>>;
  /** Counts every write, so an answer computed on older entries is recognised. */
  readonly revision: () => number;
} {
  const items = new Map(Object.entries(input.entries));
  let revision = 0;
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      if (items.get(key) === value) return;
      items.set(key, String(value));
      revision += 1;
      input.changed();
    },
    removeItem: (key) => {
      if (!items.delete(key)) return;
      revision += 1;
      input.changed();
    },
    entries: () => Object.fromEntries(items),
    revision: () => revision,
  };
}

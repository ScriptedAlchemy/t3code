// oxlint-disable effecttsgo/node-builtin-import -- the journal is a synchronous helper called from a watcher callback
import * as NodeCrypto from "node:crypto";

/** Distinct changed paths kept for readers. A reader further behind takes a new snapshot. */
const JOURNAL_CAPACITY = 4_096;

export interface FileChanges {
  readonly paths: ReadonlyArray<string>;
  readonly revision: string;
  readonly more: boolean;
}

/** Fills one page with the leading `paths` whose JSON fits in `maxBytes`. */
export function takePage(paths: Iterable<string>, maxBytes: number) {
  const page: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    bytes += Buffer.byteLength(JSON.stringify(path)) + 1;
    if (bytes > maxBytes) return { page, more: true };
    page.push(path);
  }
  return { page, more: false };
}

/**
 * The paths a watcher reported, each under its latest position, so repeated saves take one slot.
 * A revision names a position in one journal. Anything that could hide a change moves the floor,
 * and `since` then refuses every older revision instead of returning a list with a hole in it.
 */
export function makeWorkspaceFileJournal(capacity = JOURNAL_CAPACITY) {
  const epoch = NodeCrypto.randomUUID();
  const positions = new Map<string, number>();
  let head = 0;
  let floor = 0;
  const at = (position: number) => `${epoch}:${position}`;
  const reset = () => {
    positions.clear();
    floor = ++head;
  };
  const positionOf = (revision: string) => {
    const position = Number(revision.slice(epoch.length + 1));
    return revision === at(position) && position >= floor && position <= head
      ? position
      : undefined;
  };
  return {
    reset,
    record: (paths: Iterable<string>) => {
      for (const path of paths) {
        positions.delete(path);
        positions.set(path, ++head);
      }
      if (positions.size > capacity) reset();
    },
    revision: () => at(head),
    covers: (revision: string) => positionOf(revision) !== undefined,
    since: (revision: string, maxBytes: number): FileChanges | undefined => {
      const position = positionOf(revision);
      if (position === undefined) return undefined;
      const newer = [...positions].filter(([, changed]) => changed > position);
      const { page, more } = takePage(
        newer.map(([path]) => path),
        maxBytes,
      );
      // A page that ends early resumes after its last path.
      const last = more ? (newer[page.length - 1]?.[1] ?? position) : head;
      return { paths: page, revision: at(last), more };
    },
  };
}

// stepEvidence.tla.ts model-checks these functions, so this file imports nothing at runtime.

/**
 * Where plugins find the records of a kind. T3 stores no node for a step that its item can
 * rebuild, so a read of the stored nodes alone misses it.
 */
export function recordSources(kind: string): ReadonlyArray<"stored" | "rebuilt"> {
  return kind === "node" ? ["stored", "rebuilt"] : ["stored"];
}

/** Gives each record of one save a position of its own, below `reservedThrough`, in their order. */
export function nameProgressChanges<Name>(
  reservedThrough: number,
  names: ReadonlyArray<Name>,
): ReadonlyArray<{ readonly name: Name; readonly sequence: number }> {
  const first = reservedThrough - names.length;
  return names.map((name, index) => ({ name, sequence: first + index }));
}

/** A step that started or changed status and is not saved, since the first such report. */
export interface UnsavedStep {
  readonly threadId: string;
  readonly itemId: string;
  readonly sequence: number;
  readonly since: number;
}

/** A step that starts, or changes status. Text that streams into a step T3 reported is not one. */
export function isStepChange(reported: string | undefined, status: string) {
  return reported !== status;
}

export function withUnsavedStep(
  unsaved: ReadonlyArray<UnsavedStep>,
  step: UnsavedStep,
): ReadonlyArray<UnsavedStep> {
  const earlier = unsaved.find((other) => other.itemId === step.itemId);
  return [
    ...unsaved.filter((other) => other.itemId !== step.itemId),
    earlier === undefined ? step : { ...step, since: earlier.since },
  ];
}

/**
 * What a save leaves. Every record it took leaves the batch, also one too old to write: that one
 * would otherwise ask for a save that can never settle it.
 */
export function unsavedAfter(
  unsaved: ReadonlyArray<UnsavedStep>,
  save: {
    readonly taken: ReadonlyArray<{ readonly id: string; readonly sequence: number }>;
    readonly written: ReadonlyArray<{ readonly id: string; readonly sequence: number }>;
  },
): ReadonlyArray<UnsavedStep> {
  return unsaved.filter(
    (step) =>
      !save.taken.some((record) => record.id === step.itemId && record.sequence >= step.sequence),
  );
}

/**
 * The next save for waiting workers: the unsaved steps of the projects they follow, no sooner than
 * `gap` after the last one. All workers share it. A thread that a plugin pages through waits until
 * the reader rests, as the save would make the reader start over. T3's own window still saves it.
 */
export function nextSharedSave(input: {
  readonly unsaved: ReadonlyArray<{
    readonly threadId: string;
    readonly projectId: string;
    readonly readUntil: number;
  }>;
  readonly followed: ReadonlyArray<string>;
  readonly lastSave: number;
  readonly gap: number;
}): { readonly at: number; readonly threadIds: ReadonlyArray<string> } | undefined {
  const due = input.unsaved.filter((step) => input.followed.includes(step.projectId));
  if (due.length === 0) return undefined;
  const at = Math.max(input.lastSave + input.gap, Math.min(...due.map((step) => step.readUntil)));
  return {
    at,
    threadIds: due.filter((step) => step.readUntil <= at).map((step) => step.threadId),
  };
}

/**
 * A read that starts a snapshot saves its thread first, at most once in a `gap`. So it shows every
 * step reported at least `gap` ago, unless another reader pages through the thread. A read bound to
 * an earlier snapshot never saves: that would make its own snapshot stale.
 */
export function readSavesFirst(read: {
  readonly boundToSnapshot: boolean;
  readonly readUntil: number;
  readonly unsavedSince: number;
  readonly savedAt: number;
  readonly now: number;
  readonly gap: number;
}) {
  if (read.boundToSnapshot || read.now < read.readUntil) return false;
  return read.now - read.savedAt >= read.gap || read.now - read.unsavedSince >= read.gap;
}

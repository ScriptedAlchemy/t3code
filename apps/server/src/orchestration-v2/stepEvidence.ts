// stepEvidence.tla.ts model-checks these functions, so this file imports nothing at runtime.

/**
 * Where plugins find the records of a kind. T3 stores no node for a step that its item can
 * rebuild, so a read of the stored nodes alone misses it.
 */
export function recordSources(kind: string): ReadonlyArray<"stored" | "rebuilt"> {
  return kind === "node" ? ["stored", "rebuilt"] : ["stored"];
}

/** A step that starts, or changes status. Text that streams into a step T3 reported is not one. */
export function isStepChange(reported: string | undefined, status: string) {
  return reported !== status;
}

/**
 * A read that starts a snapshot saves pending step changes first, as T3's own readers do. One bound
 * to an earlier snapshot must not: the save would make that snapshot stale.
 */
export function savesStepsFirst(read: { readonly boundToSnapshot: boolean }) {
  return !read.boundToSnapshot;
}

/** Gives each record of one save a position of its own, below `reservedThrough`, in their order. */
export function nameProgressChanges<Name>(
  reservedThrough: number,
  names: ReadonlyArray<Name>,
): ReadonlyArray<{ readonly name: Name; readonly sequence: number }> {
  const first = reservedThrough - names.length;
  return names.map((name, index) => ({ name, sequence: first + index }));
}

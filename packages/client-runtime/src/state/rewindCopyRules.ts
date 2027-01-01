/**
 * Whether a save that failed takes its copy out again. A late save must not leave a copy of a
 * message that was never rewound, but a copy that was there before is another rewind's, and stays.
 */
export function removesAfterFailedSave(error: unknown): boolean {
  return (error as { readonly _tag?: unknown } | null)?._tag !== "RewindCopyExists";
}

/** Whether data erased since the copy's message was prepared covers it, so it must not stay. */
export function erasedSince<Copy>(
  erasures: ReadonlyArray<(copy: Copy) => boolean>,
  since: number,
  copy: Copy,
): boolean {
  return erasures.slice(since).some((isErased) => isErased(copy));
}

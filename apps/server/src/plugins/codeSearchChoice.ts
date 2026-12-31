// codeSearchChoice.tla.ts model-checks this function, so this file must import nothing at runtime.
/** The plugin that a change removed as the code search choice. Only the user can pick another. */
export function clearedCodeSearch(before: string | undefined, after: string | undefined) {
  return after === undefined ? before : undefined;
}

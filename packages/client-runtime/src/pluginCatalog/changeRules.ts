// tla/phone-plugin-actions.tla.ts model-checks these functions, so this file imports nothing at runtime.

/**
 * Whether an environment may get another plugin change. Asked when the change starts, because a
 * confirmation can be answered after another change began, before that render sees it.
 */
export const maySendPluginChange = (pending: string | null) => pending === null;

/**
 * Whether a failed change reads the list again: a refusal can mean another client changed the
 * plugin first. A lost answer waits for the next connection, which reads it anyway.
 */
export const rereadsAfterFailedChange = (failed: boolean, outcomeUnknown: () => boolean) =>
  failed && !outcomeUnknown();

/** Whether a finished change settles only after the list has its answer. Previews change nothing. */
export const changeRereadsCatalog = (action: string) =>
  action !== "previewRegistry" && action !== "previewRollback";

// tla/plugin-change.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** Try again sends the first attempt's command ID, so the server saves the change once. */
export const pluginChangeCommandId = <Id>(earlier: Id | undefined, create: () => Id): Id =>
  earlier ?? create();

/** What tells the server the user agreed. The app runs a `confirm` command only after they did. */
export const pluginChangeConfirmation = (confirm: unknown): { readonly confirmed?: true } =>
  confirm ? { confirmed: true } : {};

/** A retry that fails says nothing about the first attempt, which may have been saved. */
export const pluginChangeStaysUncertain = (again: boolean, replyUncertain: boolean) =>
  again || replyUncertain;

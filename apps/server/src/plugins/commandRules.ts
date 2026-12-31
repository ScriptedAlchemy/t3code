// tla/plugin-change.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** A command that already ran is answered from its receipt and never runs again. */
export const answersFromReceipt = <Receipt>(receipt: Receipt | null): receipt is Receipt =>
  receipt !== null;

/** A command that declares `confirm` runs only when the caller says the user agreed. */
export const refusesUnconfirmed = (confirm: unknown, confirmed: boolean | undefined) =>
  confirm !== undefined && confirmed !== true;

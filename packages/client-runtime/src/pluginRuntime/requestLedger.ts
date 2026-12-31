// requestLedger.tla.ts model-checks these functions, so this file must import nothing at runtime.

/** A request the host is working on, tagged with the page load that asked. */
export interface RuntimeRequest {
  readonly page: number;
  readonly id: number;
}

/**
 * The page load the host serves now and the requests it still owes that load. A reloaded page
 * numbers its requests from zero again, so an id alone never identifies a request.
 */
export interface RuntimeLedger {
  readonly page: number;
  readonly open: ReadonlyArray<RuntimeRequest>;
}

export const EMPTY_LEDGER: RuntimeLedger = { page: 0, open: [] };

/** A new page load, or none. Nothing is owed to an earlier load any more. */
export function startPage(ledger: RuntimeLedger): RuntimeLedger {
  return { page: ledger.page + 1, open: [] };
}

/** Records a request, or returns null when this load already has one open under the id. */
export function admitRequest(ledger: RuntimeLedger, id: number): RuntimeLedger | null {
  if (ledger.open.some((entry) => entry.id === id)) return null;
  return { page: ledger.page, open: [...ledger.open, { page: ledger.page, id }] };
}

/**
 * Ends a request whenever its handler settles, aborted or not. Only the request itself leaves the
 * ledger, and it is answered only while the load that asked is still open.
 */
export function settleRequest(
  ledger: RuntimeLedger,
  request: RuntimeRequest,
): { readonly ledger: RuntimeLedger; readonly answer: boolean } {
  const answer = ledger.open.some(
    (entry) => entry.page === request.page && entry.id === request.id,
  );
  const open = ledger.open.filter(
    (entry) => entry.page !== request.page || entry.id !== request.id,
  );
  return { ledger: { page: ledger.page, open }, answer };
}

// TLA-ts model: a plugin runtime page that reloads must never hear an earlier load's answers, and
// the earlier load must never refuse or clear the new load's requests. Pages reuse request ids
// from zero, and a handler may ignore its abort and settle at any time.
// Checked by scripts/tla.test.ts against the production rules in requestLedger.ts.
import {
  admitRequest,
  EMPTY_LEDGER,
  type RuntimeLedger,
  type RuntimeRequest,
  settleRequest,
  startPage,
} from "./requestLedger.ts";

type Handler = { key: RuntimeRequest; load: number; done: boolean };

let ledger: RuntimeLedger = EMPTY_LEDGER;
// The page load the view shows, counted apart from the ledger's own numbering.
let load = 0;
let handlers: Handler[] = [];
let misdelivered = false;
let refusedOwnRequest = false;

/** The current load sends request 0, as every freshly loaded page does first. */
export function pageRequests() {
  if (handlers.length >= 2) return;
  if (handlers.some((handler) => handler.load === load)) return;
  const admitted = admitRequest(ledger, 0);
  if (admitted === null) {
    refusedOwnRequest = true;
    return;
  }
  ledger = admitted;
  handlers = [...handlers, { key: { page: ledger.page, id: 0 }, load, done: false }];
}

/** The page reloads, crashes, disconnects or is detached; the host starts a new load. */
export function pageReloads() {
  if (load >= 2) return;
  load = load + 1;
  ledger = startPage(ledger);
}

/** A handler settles, whether or not it was aborted. */
export function handlerSettles(index: 0 | 1) {
  const handler = handlers[index];
  if (handler === undefined || handler.done) return;
  const settled = settleRequest(ledger, handler.key);
  ledger = settled.ledger;
  if (settled.answer && handler.load !== load) misdelivered = true;
  handlers = handlers.map((other, at) => (at === index ? { ...other, done: true } : other));
}

export function answersReachTheirOwnPage() {
  return !misdelivered;
}

export function ownRequestIsNeverRefused() {
  return !refusedOwnRequest;
}

/** Until its handler settles, the current load's request stays owed to it. */
export function pendingRequestStaysOwed() {
  return handlers.every(
    (handler) =>
      handler.done ||
      handler.load !== load ||
      ledger.open.some((entry) => entry.page === handler.key.page && entry.id === handler.key.id),
  );
}

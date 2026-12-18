import { requestWorkspaceFocus, type WorkspaceFocusTarget } from "~/lib/workspaceFocus";

type FocusResult = "focused" | "unavailable" | "cancelled";

/** Matches the focus port that `focusRuntimeRequest` accepts. */
export type RuntimeRequestFocusPort = (
  target: WorkspaceFocusTarget,
  document: Document,
  lifecycle: {
    readonly isAvailable: () => boolean;
    readonly onSettled: (result: FocusResult) => void;
    readonly signal?: AbortSignal;
  },
) => void;

/** How long a focus request may wait for its destination to commit and take focus. */
export const RUNTIME_REQUEST_FOCUS_TIMEOUT_MS = 1_500;

interface FocusPortOptions {
  readonly request?: (target: WorkspaceFocusTarget, document: Document) => void;
  readonly timeoutMs?: number;
  /** Runs the next check after the destination document's next frame. Returns a cancel. */
  readonly schedule?: (document: Document, check: () => void) => () => void;
  readonly now?: () => number;
}

function nextFrame(document: Document, check: () => void) {
  const view = document.defaultView;
  if (view) {
    const frame = view.requestAnimationFrame(check);
    return () => view.cancelAnimationFrame(frame);
  }
  const timer = setTimeout(check, 16);
  return () => clearTimeout(timer);
}

function focusIsWithin(document: Document, selector: string | undefined) {
  if (selector === undefined) return true;
  const destination = document.querySelector(selector);
  const active = document.activeElement;
  return destination !== null && active !== null && destination.contains(active);
}

/**
 * Settles a fire-and-forget workspace focus request in the destination document.
 * Abort settles cancelled at once; the host focus controller cannot be cancelled, so a
 * request it already accepted may still move focus inside that document.
 */
export function createRuntimeRequestFocusPort(
  options: FocusPortOptions = {},
): RuntimeRequestFocusPort {
  const request = options.request ?? requestWorkspaceFocus;
  const timeoutMs = options.timeoutMs ?? RUNTIME_REQUEST_FOCUS_TIMEOUT_MS;
  const schedule = options.schedule ?? nextFrame;
  const now = options.now ?? (() => performance.now());
  return (target, document, lifecycle) => {
    let settled = false;
    let cancelCheck: (() => void) | undefined;
    const settle = (result: FocusResult) => {
      if (settled) return;
      settled = true;
      cancelCheck?.();
      lifecycle.signal?.removeEventListener("abort", onAbort);
      lifecycle.onSettled(result);
    };
    const onAbort = () => settle("cancelled");
    if (lifecycle.signal?.aborted) return settle("cancelled");
    if (!lifecycle.isAvailable()) return settle("unavailable");
    lifecycle.signal?.addEventListener("abort", onAbort, { once: true });
    const deadline = now() + timeoutMs;
    const check = () => {
      cancelCheck = undefined;
      if (settled) return;
      if (lifecycle.signal?.aborted) return settle("cancelled");
      if (!lifecycle.isAvailable()) return settle("unavailable");
      if (focusIsWithin(document, target.selector)) return settle("focused");
      if (now() >= deadline) return settle("unavailable");
      cancelCheck = schedule(document, check);
    };
    request(target, document);
    if (!settled) cancelCheck = schedule(document, check);
  };
}

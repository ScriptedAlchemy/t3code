import { requestWorkspaceFocus, type WorkspaceFocusTarget } from "~/lib/workspaceFocus";

/** `shown` leaves the destination open without focus. */
type FocusResult = "focused" | "shown" | "unavailable" | "cancelled";

/** Matches the focus port that `focusRuntimeRequest` accepts. */
export type RuntimeRequestFocusPort = (
  target: WorkspaceFocusTarget,
  document: Document,
  lifecycle: {
    readonly isAvailable: () => boolean;
    /** The user is typing elsewhere, so the destination must not take focus. */
    readonly isTyping?: (() => boolean) | undefined;
    /** Selects the destination's surface. Once on screen, it stays open even without focus. */
    readonly viewer?: string;
    readonly onSettled: (result: FocusResult) => void;
    readonly signal?: AbortSignal;
  },
) => void;

/** How long a request may take to appear and take focus once its thread is on screen. */
const RUNTIME_REQUEST_FOCUS_TIMEOUT_MS = 1_500;
/** How long the thread itself may take to appear, such as on a slow page right after a reload. */
const RUNTIME_REQUEST_OPEN_TIMEOUT_MS = 10_000;
/** The most one check counts as waiting. Nothing can appear while the page is frozen. */
const LONGEST_COUNTED_FRAME_MS = 50;

interface FocusPortOptions {
  readonly request?: typeof requestWorkspaceFocus;
  readonly timeoutMs?: number;
  readonly openTimeoutMs?: number;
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

export function createRuntimeRequestFocusPort(
  options: FocusPortOptions = {},
): RuntimeRequestFocusPort {
  const request = options.request ?? requestWorkspaceFocus;
  const timeoutMs = options.timeoutMs ?? RUNTIME_REQUEST_FOCUS_TIMEOUT_MS;
  const openTimeoutMs = options.openTimeoutMs ?? RUNTIME_REQUEST_OPEN_TIMEOUT_MS;
  const schedule = options.schedule ?? nextFrame;
  const now = options.now ?? (() => performance.now());
  return (target, document, lifecycle) => {
    let settled = false;
    let cancelCheck: (() => void) | undefined;
    let cancelFocus: (() => void) | undefined;
    const settle = (result: FocusResult) => {
      if (settled) return;
      settled = true;
      cancelCheck?.();
      cancelFocus?.();
      lifecycle.signal?.removeEventListener("abort", onAbort);
      lifecycle.onSettled(result);
    };
    const onAbort = () => settle("cancelled");
    if (lifecycle.signal?.aborted) return settle("cancelled");
    if (!lifecycle.isAvailable()) return settle("unavailable");
    if (lifecycle.isTyping?.()) return settle("shown");
    lifecycle.signal?.addEventListener("abort", onAbort, { once: true });
    const { viewer } = lifecycle;
    let viewerShown = false;
    let left = viewer ? openTimeoutMs : timeoutMs;
    let checkedAt = now();
    const check = () => {
      cancelCheck = undefined;
      if (settled) return;
      if (lifecycle.signal?.aborted) return settle("cancelled");
      if (!lifecycle.isAvailable()) return settle("unavailable");
      if (focusIsWithin(document, target.selector)) return settle("focused");
      if (lifecycle.isTyping?.()) return settle("shown");
      const time = now();
      left -= Math.min(time - checkedAt, LONGEST_COUNTED_FRAME_MS);
      checkedAt = time;
      if (viewer && !viewerShown && document.querySelector(viewer)) {
        viewerShown = true;
        left = timeoutMs;
      }
      if (left <= 0)
        return settle(viewer && document.querySelector(viewer) ? "shown" : "unavailable");
      cancelCheck = schedule(document, check);
    };
    cancelFocus = request(target, document, lifecycle.isAvailable, null);
    if (!settled) cancelCheck = schedule(document, check);
  };
}

/**
 * For a request in T3's own dialog. The dialog can open over a chat, and the app's focus service
 * would look for the request in that chat's conversation. The selector already names the thread and
 * the request.
 */
export const requestDialogFocusPort = createRuntimeRequestFocusPort({
  request: ({ selector }, doc = document) => {
    if (selector === undefined) return undefined;
    const focus = () => {
      const request = doc.querySelector<HTMLElement>(selector);
      if (request === null) return false;
      request.focus({ preventScroll: true });
      request.scrollIntoView({ block: "nearest" });
      return true;
    };
    if (focus()) return undefined;
    const rendered = new MutationObserver(() => {
      if (focus()) rendered.disconnect();
    });
    rendered.observe(doc.body, { childList: true, subtree: true });
    return () => rendered.disconnect();
  },
});

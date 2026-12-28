import { PREVIEW_URL_MAX_LENGTH } from "@t3tools/contracts/preview";
import type { PreviewStreamClient } from "@t3tools/client-runtime/preview/server-browser-stream";
import type {
  BrowserActionRefusal,
  BrowserActionResult,
  BrowserSnapshot,
} from "@t3tools/plugin-api/ui";

export interface PreviewExtensionBinding {
  readonly key: string;
  readonly runtimeTabId: string;
  readonly connection: object | null;
}

export interface PreviewExtensionState {
  readonly binding: PreviewExtensionBinding | null;
  readonly renderer: BrowserSnapshot["renderer"];
  readonly visible: boolean;
  readonly canOperate: boolean;
  readonly control: BrowserSnapshot["control"];
  readonly hasPage: boolean;
  readonly ready: boolean;
}

interface PreviewExtensionRoutes {
  readonly native: {
    readonly navigate: (runtimeTabId: string, url: string) => Promise<boolean | void>;
    readonly reload: (runtimeTabId: string) => Promise<void>;
  } | null;
  readonly streamed: () => {
    readonly navigate: (url: string) => boolean;
    readonly reload: () => boolean;
    readonly withControl: PreviewStreamClient["withControl"];
  } | null;
  readonly deniesNavigation: (url: string) => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly onNavigate: (url: string) => void;
}

const dispatched = Object.freeze({ status: "dispatched" } as const);
const failed = Object.freeze({ status: "failed" } as const);

export function previewExtensionDisabledReason(state: PreviewExtensionState) {
  if (!state.visible) return "inactive" as const;
  if (!state.binding?.connection || !state.ready || state.renderer === "unavailable")
    return "unavailable" as const;
  if (!state.canOperate) return "permission-denied" as const;
  return null;
}

function absoluteHttpUrl(input: string): string | null {
  if (
    input.length === 0 ||
    input.length > PREVIEW_URL_MAX_LENGTH ||
    /[\u0000-\u0020\u007f]/.test(input) ||
    !/^https?:\/\/[^/\\]/i.test(input)
  )
    return null;
  try {
    const url = new URL(input);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      url.hostname.length > 0 &&
      url.href.length <= PREVIEW_URL_MAX_LENGTH
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function createPreviewExtensionActions(
  binding: PreviewExtensionBinding,
  readState: () => PreviewExtensionState,
  routes: PreviewExtensionRoutes,
) {
  const refused = (reason: BrowserActionRefusal): BrowserActionResult => ({
    status: "refused",
    reason,
  });
  const blocked = (state: PreviewExtensionState, url: string | null, signal: AbortSignal) => {
    if (signal.aborted) return "inactive";
    if (
      state.binding?.key !== binding.key ||
      state.binding.runtimeTabId !== binding.runtimeTabId ||
      state.binding.connection !== binding.connection
    )
      return "stale-target";
    const reason = previewExtensionDisabledReason(state);
    if (reason !== null) return reason;
    if (url === null) return state.hasPage ? null : "unavailable";
    return routes.deniesNavigation(url) ? "navigation-policy" : null;
  };
  const dispatch = async (
    input: { readonly type: "navigate"; readonly url: string } | { readonly type: "reload" },
    signal: AbortSignal,
  ): Promise<BrowserActionResult> => {
    const url = input.type === "navigate" ? absoluteHttpUrl(input.url) : null;
    if (input.type === "navigate" && url === null) return refused("invalid-url");
    const state = readState();
    const reason = blocked(state, url, signal);
    if (reason !== null) return refused(reason);
    try {
      if (state.renderer === "streamed") {
        const stream = routes.streamed();
        if (stream === null) return refused("unavailable");
        const pending = new AbortController();
        let refusal: BrowserActionRefusal = "not-controlling";
        const revalidate = () => {
          if (pending.signal.aborted) return;
          const reason = blocked(readState(), url, signal);
          if (reason !== null || routes.streamed() !== stream) {
            refusal = reason ?? "stale-target";
            pending.abort();
          }
        };
        const unsubscribe = routes.subscribe(revalidate);
        let sent: boolean;
        try {
          sent = await stream.withControl(AbortSignal.any([signal, pending.signal]), () => {
            revalidate();
            return (
              !pending.signal.aborted && (url === null ? stream.reload() : stream.navigate(url))
            );
          });
        } finally {
          unsubscribe();
        }
        if (!sent) return refused(signal.aborted ? "inactive" : refusal);
      } else if (state.renderer === "native" && routes.native !== null) {
        if (url === null) await routes.native.reload(binding.runtimeTabId);
        else if ((await routes.native.navigate(binding.runtimeTabId, url)) === false)
          return dispatched;
      } else {
        return refused("unavailable");
      }
      if (url !== null) routes.onNavigate(url);
      return dispatched;
    } catch {
      return failed;
    }
  };
  return Object.freeze({
    navigate: (url: string, signal: AbortSignal) => dispatch({ type: "navigate", url }, signal),
    reload: (signal: AbortSignal) => dispatch({ type: "reload" }, signal),
  });
}

import { PREVIEW_URL_MAX_LENGTH } from "@t3tools/contracts";
import type { BrowserActionResult, BrowserActions, BrowserSnapshot } from "@t3tools/plugin-api/ui";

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
    readonly navigate: (runtimeTabId: string, url: string) => Promise<void>;
    readonly reload: (runtimeTabId: string) => Promise<void>;
  } | null;
  readonly streamed: () => {
    readonly navigate: (url: string) => boolean;
    readonly reload: () => boolean;
    /** Claims the server's control lease; false when another viewer holds it. */
    readonly takeControl: () => boolean;
  } | null;
  readonly deniesNavigation: (url: string) => boolean;
  readonly onNavigate: (url: string) => void;
}

const dispatched = Object.freeze({ status: "dispatched" } as const);
const failed = Object.freeze({ status: "failed" } as const);

/**
 * Why a toolbar action cannot run at all. Not being in control is not listed: the
 * streamed route claims the lease on the first click, and the native bridge acts on
 * the webContents directly, so the user never has to click twice.
 */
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

/** The live check and route invocation are synchronous; a sent action cannot be recalled. */
export function createPreviewExtensionActions(
  binding: PreviewExtensionBinding,
  readState: () => PreviewExtensionState,
  routes: PreviewExtensionRoutes,
): BrowserActions {
  const dispatch = async (
    input: { readonly type: "navigate"; readonly url: string } | { readonly type: "reload" },
  ): Promise<BrowserActionResult> => {
    const url = input.type === "navigate" ? absoluteHttpUrl(input.url) : null;
    if (input.type === "navigate" && url === null)
      return { status: "refused", reason: "invalid-url" };
    const state = readState();
    if (
      state.binding?.key !== binding.key ||
      state.binding.runtimeTabId !== binding.runtimeTabId ||
      state.binding.connection !== binding.connection
    )
      return { status: "refused", reason: "stale-target" };
    const disabled = previewExtensionDisabledReason(state);
    if (disabled !== null) return { status: "refused", reason: disabled };
    if (url !== null && routes.deniesNavigation(url))
      return { status: "refused", reason: "navigation-policy" };
    if (input.type === "reload" && !state.hasPage)
      return { status: "refused", reason: "unavailable" };
    try {
      if (state.renderer === "streamed") {
        const stream = routes.streamed();
        if (stream === null) return { status: "refused", reason: "unavailable" };
        // The first click takes control and runs the action; a refused lease is the
        // one case the action cannot run, and the plugin is told so.
        if (state.control !== "human" && !stream.takeControl())
          return { status: "refused", reason: "not-controlling" };
        const sent = input.type === "navigate" ? stream.navigate(url!) : stream.reload();
        if (!sent) return { status: "refused", reason: "not-controlling" };
      } else if (state.renderer === "native" && routes.native !== null) {
        if (input.type === "navigate") await routes.native.navigate(binding.runtimeTabId, url!);
        else await routes.native.reload(binding.runtimeTabId);
      } else {
        return { status: "refused", reason: "unavailable" };
      }
      if (url !== null) routes.onNavigate(url);
      return dispatched;
    } catch {
      return failed;
    }
  };
  return Object.freeze({
    navigate: (url: string) => dispatch({ type: "navigate", url }),
    reload: () => dispatch({ type: "reload" }),
  });
}

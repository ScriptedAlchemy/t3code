import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { resolveWorkspaceRuntimeRequest } from "@t3tools/client-runtime/state/plugin-activity";
import type { ScopedThreadRef, ServerConfig } from "@t3tools/contracts";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  ActivityScope,
  WorkspaceActionResult,
  WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import type { RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";

import type { WorkspaceFocusTarget } from "~/lib/workspaceFocus";

export type RuntimeRequestResource = Extract<WorkspaceResource, { kind: "runtime-request" }>;

type RequestContribution = Pick<RegisteredWorkspacePanel, "pluginId" | "releaseId">;
type LiveRequest = NonNullable<ReturnType<typeof resolveWorkspaceRuntimeRequest>>;

export function requestDestination(input: {
  readonly ownThread: boolean;
  readonly popout: Window | null | undefined;
  readonly view: Window;
  readonly mainWindow: Window;
}) {
  const { ownThread, popout, view, mainWindow } = input;
  const destination = ownThread ? view : (popout ?? mainWindow);
  return {
    window: destination,
    otherWindow: destination !== view,
    inPanel: !ownThread && !popout && view === mainWindow,
  };
}

type FocusResult = "focused" | "unavailable" | "cancelled";

export type RuntimeRequestFocusController = (
  target: WorkspaceFocusTarget,
  document: Document,
  lifecycle: {
    readonly isAvailable: () => boolean;
    readonly onSettled: (result: FocusResult) => void;
    readonly signal?: AbortSignal;
  },
) => void;

export function focusRuntimeRequest(input: {
  readonly target: ScopedThreadRef;
  readonly request: LiveRequest;
  readonly destination: ReturnType<typeof requestDestination>;
  readonly open: () => void | boolean;
  readonly focus: RuntimeRequestFocusController;
  readonly isCurrent?: () => boolean;
  readonly isAvailable: () => boolean;
  readonly onUnavailable: () => void;
  readonly signal?: AbortSignal;
}): Promise<WorkspaceActionResult> {
  const { target, request, destination, signal } = input;
  const isCurrent = () => !signal?.aborted && (input.isCurrent?.() ?? true);
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: WorkspaceActionResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
      if (result.status === "refused" && result.reason === "unavailable") input.onUnavailable();
    };
    const onAbort = () => settle({ status: "refused", reason: "inactive" });
    const isAvailable = () => !settled && isCurrent() && input.isAvailable();
    const onSettled = (result: FocusResult) => {
      if (settled) return;
      if (result === "cancelled" || !isCurrent()) {
        onAbort();
      } else if (result === "unavailable" || !input.isAvailable()) {
        settle({ status: "refused", reason: "unavailable" });
      } else {
        settle(
          destination.otherWindow
            ? { status: "completed", returnFocus: false }
            : { status: "completed" },
        );
      }
    };
    try {
      if (!isCurrent()) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!isAvailable() || input.open() === false || !isAvailable()) {
        onSettled("unavailable");
        return;
      }
      input.focus(
        {
          area: destination.inPanel
            ? "panel"
            : request.kind === "user_input"
              ? "composer"
              : "conversation",
          selector: `[data-chat-thread-key="${CSS.escape(scopedThreadKey(target))}"] [data-runtime-request-id="${CSS.escape(request.id)}"]`,
        },
        destination.window.document,
        { isAvailable, onSettled, ...(signal && { signal }) },
      );
    } catch {
      settle({ status: "failed" });
    }
  });
}

export function workspaceRuntimeRequestGeneration(
  config: ServerConfig | null,
  scope: Pick<ActivityScope, "environmentId">,
  entry: RequestContribution,
) {
  if (config?.environment.environmentId !== scope.environmentId) return null;
  const plugins = config.featurePlugins?.filter((plugin) => plugin.pluginId === entry.pluginId);
  const plugin = plugins?.[0];
  return plugins?.length === 1 &&
    plugin?.available &&
    plugin.releaseId === entry.releaseId &&
    plugin.hostApiVersion === featureHostCompatibility.hostApiVersion
    ? (plugin.generation ?? null)
    : null;
}

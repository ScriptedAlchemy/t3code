import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type ProjectId, type ScopedThreadRef } from "@t3tools/contracts";
import type { WorkspacePanelProps } from "@t3tools/plugin-api/ui";
import { isHostPath } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";

export type OperatorActivity = NonNullable<WorkspacePanelProps["operatorActivity"]>;
type ViewKind = Exclude<OperatorActivity["kind"], "composing" | "sent" | "approved">;

const viewKinds: ReadonlySet<string> = new Set<ViewKind>([
  "focused",
  "subagent",
  "pr",
  "issue",
  "file",
  "diff",
  "terminal",
  "preview",
  "history",
  "request",
  "repository",
  "plan",
  "device",
]);
const isThreadId = Schema.is(ThreadId);
const isViewKind = (kind: string | null): kind is ViewKind => kind !== null && viewKinds.has(kind);
const ownerSelector = "[data-operator-owner-thread-key], [data-chat-thread-key]";
const hiddenSelector =
  '[hidden], [inert], [data-closed], [aria-hidden="true"], [data-workspace-unavailable="true"]';

export const OPERATOR_ACTIVITY_IDLE_MS = 2500;

export function operatorActionKind(event: Event): "sent" | "approved" | undefined {
  const detail: unknown = "detail" in event ? event.detail : undefined;
  if (typeof detail !== "object" || detail === null || !("kind" in detail)) return;
  if (detail.kind === "sent" || detail.kind === "approved") return detail.kind;
}

export function operatorActivityScope(threadRef: ScopedThreadRef, projectId: ProjectId) {
  const threadKey = scopedThreadKey(threadRef);
  const ownsChatColumn = (column: Element | null) =>
    column?.getAttribute("data-chat-thread-key") === threadKey &&
    column.getAttribute("data-chat-project-id") === projectId;
  const owns = (owner: Element | null) => {
    if (!owner) return false;
    if (owner.hasAttribute("data-operator-owner-thread-key")) {
      return (
        owner.getAttribute("data-operator-owner-thread-key") === threadKey &&
        owner.getAttribute("data-operator-owner-project-id") === projectId
      );
    }
    return ownsChatColumn(owner);
  };
  return {
    chatColumn(element: Element | null) {
      const column = element?.closest("[data-chat-thread-key]") ?? null;
      return ownsChatColumn(column) &&
        element?.isConnected &&
        !element.closest(`[data-side-chat-pane], ${hiddenSelector}`)
        ? column
        : null;
    },
    viewActivity(element: Element | null): OperatorActivity | undefined {
      const marker = element?.closest("[data-operator-activity]");
      if (
        !marker ||
        !element?.isConnected ||
        marker.closest(hiddenSelector) ||
        element.closest("[hidden], [inert]")
      )
        return;
      const kind = marker.getAttribute("data-operator-activity");
      if (!isViewKind(kind) || !owns(marker.closest(ownerSelector))) return;

      const targetThreadId = marker.getAttribute("data-operator-thread-id");
      const pane = element.closest("[data-side-chat-pane]");
      const owner = element.closest(ownerSelector);
      if (pane) {
        if (
          kind !== "subagent" ||
          !isThreadId(targetThreadId) ||
          pane.getAttribute("data-side-chat-pane") !== targetThreadId ||
          (!owns(owner) &&
            (owner?.getAttribute("data-chat-thread-key") !==
              scopedThreadKey(scopeThreadRef(threadRef.environmentId, targetThreadId)) ||
              owner.getAttribute("data-chat-project-id") !== projectId))
        ) {
          return;
        }
      } else if (!owns(owner)) return;

      const markedNumber = marker.getAttribute("data-operator-number");
      const number = markedNumber && /^[1-9]\d*$/.test(markedNumber) ? Number(markedNumber) : NaN;
      const path = marker.getAttribute("data-operator-path");
      return {
        kind,
        ...(isThreadId(targetThreadId) && { targetThreadId }),
        ...(Number.isSafeInteger(number) && { number }),
        ...(path !== null &&
          !isHostPath(path) &&
          !/[\0\\:]/.test(path) &&
          path.split("/").every((part) => part && part !== "." && part !== "..") && { path }),
      };
    },
  };
}

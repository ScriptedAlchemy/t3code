import { useLayoutEffect, useRef } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";

type OperatorActionKind = "sent" | "approved";

export function useOperatorAction(threadKey: string) {
  const chatColumnRef = useRef<HTMLDivElement>(null);
  const routeLifetimeRef = useRef<{ readonly threadKey: string } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates pending actions when the owning route leaves
  useLayoutEffect(() => {
    routeLifetimeRef.current = { threadKey };
    return () => {
      routeLifetimeRef.current = null;
    };
  }, [threadKey]);

  const captureOperatorAction = useStableCallback((kind: OperatorActionKind) => {
    const column = chatColumnRef.current;
    const routeLifetime = routeLifetimeRef.current;
    const ownerDocument = column?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (!column || !routeLifetime || !ownerWindow) return;

    const isVisibleOwner = () =>
      column === chatColumnRef.current &&
      routeLifetime === routeLifetimeRef.current &&
      column.dataset.chatThreadKey === routeLifetime.threadKey &&
      column.ownerDocument === ownerDocument &&
      column.isConnected &&
      ownerDocument.visibilityState === "visible" &&
      !column.closest("[inert], [hidden]") &&
      column.checkVisibility?.({ visibilityProperty: true }) !== false;
    if (!isVisibleOwner()) return;

    return () => {
      if (isVisibleOwner()) {
        column.dispatchEvent(
          new ownerWindow.CustomEvent("t3:operator-action", { bubbles: true, detail: { kind } }),
        );
      }
    };
  });
  return { chatColumnRef, captureOperatorAction };
}

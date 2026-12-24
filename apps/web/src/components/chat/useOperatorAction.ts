import { createContext, useLayoutEffect, useRef } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

/**
 * Call it in the handler of the user's own input, then call the result once the server accepts.
 * A scripted event reports nothing, and neither does a reply after the user left the thread.
 */
export type CaptureOperatorAction = (
  kind: "sent" | "approved",
  event: { readonly isTrusted: boolean },
) => (() => void) | undefined;

export const OperatorActionContext = createContext<CaptureOperatorAction>(() => undefined);

/** Tells this chat's workspace panels that the user sent or approved something, and only that. */
export function useOperatorAction(threadKey: string) {
  const chatColumnRef = useRef<HTMLDivElement>(null);
  const visitRef = useRef<{ readonly threadKey: string } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops actions still waiting for the server when the user leaves the thread
  useLayoutEffect(() => {
    visitRef.current = { threadKey };
    return () => {
      visitRef.current = null;
    };
  }, [threadKey]);

  const captureOperatorAction = useStableCallback(
    (...[kind, event]: Parameters<CaptureOperatorAction>) => {
      const column = chatColumnRef.current;
      const visit = visitRef.current;
      const view = column?.ownerDocument.defaultView;
      if (!event.isTrusted || !column || !visit || !view) return;
      return () => {
        if (visitRef.current !== visit || !column.isConnected) return;
        column.dispatchEvent(
          new view.CustomEvent("t3:operator-action", { bubbles: true, detail: { kind } }),
        );
      };
    },
  );
  return { chatColumnRef, captureOperatorAction };
}

import { useLayoutEffect, useRef } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { holdInSlot } from "./screenViews";
import { SLOT_ATTRIBUTE } from "./stageElement";

/** An empty box the window's stage puts the view in. The right panel has one, and the full page. */
export function ScreenViewSlot({ viewId }: { readonly viewId: string }) {
  const view = useOwnerWindow();
  const slot = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the view's one DOM element to this slot before it paints, and back before React removes the slot
  useLayoutEffect(() => holdInSlot(view, viewId, slot.current!), [view, viewId]);
  return (
    <div
      ref={slot}
      {...{ [SLOT_ATTRIBUTE]: viewId }}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    />
  );
}

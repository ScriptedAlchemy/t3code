import { placementOf } from "@t3tools/client-runtime/pluginRuntime/screenViewRules";
import { useRouter } from "@tanstack/react-router";
import { use, useLayoutEffect, useState } from "react";

import { useUiCompositionValue } from "~/federation/uiComposition";
import { useOwnerWindow } from "~/lib/ownerWindow";
import type { RightPanelSurface } from "~/rightPanelStore";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import {
  closeScreenViews,
  coverConversation,
  showConversation,
  type ShownConversation,
} from "./screenViewNavigation";
import { sendToScreenView, useHostedScreenView } from "./screenViews";

/**
 * Keeps the window's live plugin views beside the chat it shows. `shown` is undefined until the
 * chat knows its project, and null for a chat no view can stand beside.
 */
export function useConversationScreenView(input: {
  /** A side chat or a dialog's chat, which is not the window's own. */
  readonly embedded: boolean;
  readonly shown: ShownConversation | null | undefined;
  readonly surfaces: ReadonlyArray<RightPanelSurface>;
  /** The tab on screen, if the panel is open. */
  readonly front: RightPanelSurface | null;
}) {
  const view = useOwnerWindow();
  const router = useRouter();
  const background = use(BackgroundThreadContext);
  const registered = useUiCompositionValue((snapshot) => snapshot.screenViews);
  const viewIdOf = (surface: RightPanelSurface | null) =>
    surface?.kind === "plugin-panel" &&
    registered.some((entry) => entry.id === surface.contributionId)
      ? surface.contributionId
      : null;
  const front = viewIdOf(input.front);
  const tabs = input.surfaces.flatMap((surface) => viewIdOf(surface) ?? []);
  const { embedded, shown } = input;
  // Rebuilt by every render of the chat, so only a real change moves the views.
  const key = JSON.stringify([shown, tabs]);
  const [current, setCurrent] = useState({ key, shown, tabs });
  if (current.key !== key) setCurrent({ key, shown, tabs });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the window's views to the conversation the route shows, in their store, before it paints
  useLayoutEffect(() => {
    if (embedded) return;
    if (background) coverConversation(view);
    else if (current.shown === null) closeScreenViews(view);
    else if (current.shown) showConversation(view, router, current.shown, current.tabs, front);
  }, [embedded, background, view, router, current, front]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a chat that leaves the window takes no more views
  useLayoutEffect(() => {
    if (!embedded) return () => coverConversation(view);
  }, [embedded, view]);
  const { location } = useHostedScreenView(view, front);
  return {
    /** Null while the panel shows something else. */
    size: front === null ? null : placementOf(location),
    resize: (size: "docked" | "full") => {
      if (front !== null) sendToScreenView(view, front, { type: "resize", size });
    },
  };
}

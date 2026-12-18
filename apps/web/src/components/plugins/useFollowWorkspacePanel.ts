import type { ScopedThreadRef } from "@t3tools/contracts";
import { isHostPath } from "@t3tools/shared/path";
import { use, useLayoutEffect, useRef, useState } from "react";

import { getUiComposition } from "~/federation/uiComposition";
import {
  type RightPanelSurface,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { BackgroundThreadContext } from "../chat/backgroundThread";

// A file which was frontmost in the *destination* thread is a useful
// starting point. Keep it tied to the two actual tabs, never persisted.
const previousFiles = new WeakMap<
  RightPanelSurface,
  { readonly surface: RightPanelSurface; readonly workspaceRoot: string }
>();

export function followedFile(
  thread: ScopedThreadRef,
  contributionId: string,
  workspaceRoot: string | undefined,
) {
  const { byThreadKey } = useRightPanelStore.getState();
  const panel = selectActiveRightPanelSurface(byThreadKey, thread);
  if (panel?.kind !== "plugin-panel" || panel.contributionId !== contributionId) return;
  const previous = previousFiles.get(panel);
  if (previous && previous.workspaceRoot !== workspaceRoot) {
    previousFiles.delete(panel);
    return;
  }
  const file = previous?.surface;
  if (file?.kind !== "file" || file.attachment) return;
  const path = file.relativePath;
  if (
    isHostPath(path) ||
    /[\0\\:]/.test(path) ||
    !path.split("/").every((part) => part && part !== "." && part !== "..")
  )
    return;
  if (selectThreadRightPanelState(byThreadKey, thread).surfaces.includes(file)) return path;
}

export function useFollowWorkspacePanel(
  thread: ScopedThreadRef | null,
  workspaceRoot: string | undefined,
) {
  const background = use(BackgroundThreadContext);
  const previous = useRef<ScopedThreadRef | null>(null);
  const [session] = useState(() => Object.freeze({}));
  // Carry just the visible tab. The host still creates a new scoped panel and
  // disposes its predecessor's subscriptions, actions and navigation lease.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- transfer an opt-in tab in the external panel store before the destination paints
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = background ? null : thread;
    if (
      background ||
      !from ||
      !thread ||
      from.environmentId !== thread.environmentId ||
      from.threadId === thread.threadId
    )
      return;
    const store = useRightPanelStore.getState();
    const tab = selectActiveRightPanelSurface(store.byThreadKey, from);
    if (tab?.kind !== "plugin-panel") return;
    const panel = getUiComposition()
      .getSnapshot()
      .workspacePanels.find((p) => p.id === tab.contributionId);
    if (!panel?.followActiveThread) return;
    const { maximized } = selectThreadRightPanelState(store.byThreadKey, from);
    const destination = selectActiveRightPanelSurface(store.byThreadKey, thread);
    store.openPluginPanel(thread, panel.id, panel.title);
    const opened = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, thread);
    if (opened?.kind === "plugin-panel" && opened.contributionId === panel.id) {
      previousFiles.delete(opened);
      if (workspaceRoot !== undefined && destination?.kind === "file" && !destination.attachment)
        previousFiles.set(opened, { surface: destination, workspaceRoot });
    }
    store.setMaximized(thread, maximized === true);
  }, [thread, background, workspaceRoot]);
  return !background && thread ? session : undefined;
}

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useWorkspacePanels } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry, RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import { isHostPath } from "@t3tools/shared/path";
import { use, useLayoutEffect, useRef, useState } from "react";

import {
  getUiComposition,
  useUiComposition,
  useUiCompositionValue,
} from "~/federation/uiComposition";
import {
  type RightPanelSurface,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { BackgroundThreadContext } from "../chat/backgroundThread";

export function openRegisteredWorkspacePanel(
  thread: ScopedThreadRef,
  registry: ComposerUiRegistry,
  panel: RegisteredWorkspacePanel,
) {
  // Instance ids are local to a registry and can repeat after a provider reload.
  if (
    registry !== getUiComposition() ||
    !registry
      .getSnapshot()
      .workspacePanels.some(
        (current) => current.id === panel.id && current.instanceId === panel.instanceId,
      )
  )
    return null;
  return useRightPanelStore.getState().openPluginPanel(thread, panel.id, panel.title);
}

export function useWorkspacePanelActions(thread: ScopedThreadRef | undefined) {
  const registry = useUiComposition();
  const views = useUiCompositionValue((snapshot) => snapshot.screenViews);
  // A screen's live view is listed once, under its screen.
  const panels = useWorkspacePanels(registry).filter(
    (panel) => !views.some((view) => view.id === panel.id),
  );
  return thread
    ? panels.map((panel) => ({
        id: panel.id,
        pluginId: panel.pluginId,
        releaseId: panel.releaseId,
        title: panel.title,
        /** False when the panel is gone or this thread has no right panel of its own. */
        onOpen: () => openRegisteredWorkspacePanel(thread, registry, panel) !== null,
      }))
    : [];
}

type PanelTab = Extract<RightPanelSurface, { kind: "plugin-panel" }>;
type DisplacedFile = {
  readonly file: Extract<RightPanelSurface, { kind: "file" }>;
  readonly workspaceRoot: string;
  readonly instanceId: number;
};

// A hint belongs to the actual destination tabs, never to a saved path or reopened tab.
const previousFiles = new WeakMap<ComposerUiRegistry, WeakMap<RightPanelSurface, DisplacedFile>>();

/** The file each followed tab took the place of, which its plugin may open at. */
export const displacedFiles = {
  remember(
    tab: PanelTab,
    file: DisplacedFile["file"],
    workspaceRoot: string,
    instanceId: number,
    registry = getUiComposition(),
  ) {
    const path = file.relativePath;
    if (
      file.attachment ||
      isHostPath(path) ||
      /[\0\\:]/.test(path) ||
      !path.split("/").every((part) => part && part !== "." && part !== "..")
    )
      return;
    let files = previousFiles.get(registry);
    if (!files) {
      files = new WeakMap();
      previousFiles.set(registry, files);
    }
    files.set(tab, { file, workspaceRoot, instanceId });
  },
  forget(tab: PanelTab, registry = getUiComposition()) {
    previousFiles.get(registry)?.delete(tab);
  },
};

export function followedFile(
  thread: ScopedThreadRef,
  contributionId: string,
  workspaceRoot: string | undefined,
) {
  const { byThreadKey } = useRightPanelStore.getState();
  const panel = selectActiveRightPanelSurface(byThreadKey, thread);
  if (panel?.kind !== "plugin-panel" || panel.contributionId !== contributionId) return;
  const registry = getUiComposition();
  const previous = previousFiles.get(registry)?.get(panel);
  if (!previous) return;
  const { workspacePanels, screenViews } = registry.getSnapshot();
  const followers = [
    ...workspacePanels.filter((entry) => entry.followActiveThread),
    ...screenViews,
  ];
  if (
    previous.workspaceRoot !== workspaceRoot ||
    !followers.some(
      (entry) => entry.id === contributionId && entry.instanceId === previous.instanceId,
    ) ||
    !selectThreadRightPanelState(byThreadKey, thread).surfaces.includes(previous.file)
  ) {
    displacedFiles.forget(panel);
    return;
  }
  return previous.file.relativePath;
}

export function followWorkspacePanel(
  from: ScopedThreadRef,
  thread: ScopedThreadRef,
  workspaceRoot: string | undefined,
  registry: ComposerUiRegistry,
  panels: readonly RegisteredWorkspacePanel[],
) {
  if (from.environmentId !== thread.environmentId || from.threadId === thread.threadId) return;
  const store = useRightPanelStore.getState();
  const tab = selectActiveRightPanelSurface(store.byThreadKey, from);
  if (tab?.kind !== "plugin-panel") return;
  const panel = panels.find((entry) => entry.id === tab.contributionId);
  if (!panel?.followActiveThread) return;
  const destination = selectActiveRightPanelSurface(store.byThreadKey, thread);
  const opened = openRegisteredWorkspacePanel(thread, registry, panel);
  if (!opened) return;
  store.setMaximized(
    thread,
    selectThreadRightPanelState(store.byThreadKey, from).maximized === true,
  );
  if (!workspaceRoot || destination?.kind !== "file") return;
  displacedFiles.remember(opened, destination, workspaceRoot, panel.instanceId, registry);
  return () => displacedFiles.forget(opened, registry);
}

export function useFollowWorkspacePanel(
  thread: ScopedThreadRef | null,
  workspaceRoot: string | undefined,
) {
  const background = use(BackgroundThreadContext);
  const registry = useUiComposition();
  const panels = useWorkspacePanels(registry);
  const active = background ? null : thread;
  const previous = useRef<{
    thread: ScopedThreadRef;
    registry: ComposerUiRegistry;
    panels: readonly RegisteredWorkspacePanel[];
  } | null>(null);
  const environmentId = active?.environmentId;
  const [session, setSession] = useState(() => ({
    registry,
    environmentId,
    identity: Object.freeze({}),
  }));
  if (session.registry !== registry || session.environmentId !== environmentId) {
    setSession({ registry, environmentId, identity: Object.freeze({}) });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- transfer the visible opt-in tab in the external store before the destination paints
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = active ? { thread: active, registry, panels } : null;
    if (from && active)
      return followWorkspacePanel(from.thread, active, workspaceRoot, from.registry, from.panels);
  }, [active, registry, panels, workspaceRoot]);
  return active ? session.identity : undefined;
}

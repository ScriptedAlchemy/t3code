import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";

import * as previewRuntime from "./browser/previewRuntime";
import { type ClosedViewEntry, useClosedViewStore } from "./closedViewStore";
import {
  followedFile,
  followWorkspacePanel,
  openRegisteredWorkspacePanel,
} from "./components/plugins/useFollowWorkspacePanel";
import { installUiComposition } from "./federation/uiComposition";
import { __setClientSettingsForTests } from "./hooks/useSettings";
import { readThreadPreviewState, resetPreviewStateForTests } from "./previewStateStore";
import { planNextReopen, type ReopenOwnerState, reopenClosedView } from "./reopenClosedView";
import {
  selectThreadRightPanelState,
  showPanelOnPage,
  type ThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};
const snapshot: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "old-tab",
  navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
  canGoBack: false,
  canGoForward: false,
  viewport: { _tag: "freeform", width: 1200, height: 800 },
  profileId: "work",
  zoomFactor: 1.5,
  colorScheme: "dark",
  updatedAt: "2026-09-22T12:00:00.000Z",
};

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  resetPreviewStateForTests();
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
});

function installPanels() {
  const release: UiPluginRelease = {
    format: 1,
    pluginId: "example/workspace",
    releaseId: "v1",
    hostApiVersion: "1",
    reactVersion: "19.3.0",
    contributions: [
      { kind: "workspace.panel", localId: "pane", title: "Inspection", order: 0 },
      { kind: "workspace.panel", localId: "fixed", title: "Fixed", order: 1 },
    ],
    artifacts: { web: { entry: "/plugins/workspace/mf-manifest.json", expose: "./ui" } },
  };
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  const register = () =>
    registry.register(release, {
      uiPlugin: {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "web",
        contributions: [
          {
            kind: "workspace.panel",
            localId: "pane",
            Component: () => null,
            followActiveThread: true,
          },
          { kind: "workspace.panel", localId: "fixed", Component: () => null },
        ],
      },
    });
  const unregister = register();
  const [panel, fixed] = registry.getSnapshot().workspacePanels;
  return {
    registry,
    panel: panel!,
    fixed: fixed!,
    register,
    unregister,
    [Symbol.dispose]: installUiComposition(registry),
  };
}

describe("workspace panel lifetime", () => {
  it("reopens against the current registration and refuses stale launch actions", async () => {
    using owner = installPanels();
    const { registry, panel } = owner;
    const store = useRightPanelStore.getState();
    store.open(threadRef, "diff");
    store.openPluginPanel(threadRef, panel.id, "Previous title");
    const tab = store.openPluginPanel(threadRef, panel.id, "Saved title")!;
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "diff",
      "plugin-panel:example%2Fworkspace%2Fpane",
    ]);
    store.closeSurface(threadRef, tab.id);
    const closed = useClosedViewStore.getState().entries[0]!;
    expect(closed).toMatchObject({ kind: "panel-tab", threadRef, surface: tab });
    owner.unregister();
    const openPreview = rs.fn();
    expect(await reopenClosedView(closed, { workspaceAvailable: true, openPreview })).toBe(false);
    owner.register();
    expect(openRegisteredWorkspacePanel(threadRef, registry, panel)).toBeNull();
    expect(await reopenClosedView(closed, { workspaceAvailable: false, openPreview })).toBe(false);
    expect(state().activeSurfaceId).toBe("diff");
    using replacement = installPanels();
    expect(replacement.panel.instanceId).toBe(panel.instanceId);
    expect(openRegisteredWorkspacePanel(threadRef, registry, panel)).toBeNull();
    expect(await reopenClosedView(closed, { workspaceAvailable: true, openPreview })).toBe(true);
    expect(state().surfaces).toEqual([
      { id: "diff", kind: "diff" },
      { ...tab, title: "Inspection" },
    ]);
    expect(openPreview).not.toHaveBeenCalled();
  });

  it("follows only a visible opt-in panel and ties its file hint to the destination tabs and checkout", () => {
    using owner = installPanels();
    const { registry, panel, fixed } = owner;
    const store = useRightPanelStore.getState();
    const destination = { ...threadRef, threadId: "other" as ScopedThreadRef["threadId"] };
    const panels = registry.getSnapshot().workspacePanels;
    const follow = (target = destination) =>
      followWorkspacePanel(threadRef, target, "/checkout", registry, panels);
    const file = (root = "/checkout") => followedFile(destination, panel.id, root);
    const state = (target = destination) =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, target);
    store.openFile(destination, "src/file.ts");
    openRegisteredWorkspacePanel(threadRef, registry, fixed);
    follow();
    expect(state().activeSurfaceId).toBe("file:src/file.ts");
    const origin = openRegisteredWorkspacePanel(threadRef, registry, panel)!;
    store.close(threadRef);
    follow();
    expect(state().activeSurfaceId).toBe("file:src/file.ts");
    store.activateSurface(threadRef, origin.id);
    store.setMaximized(threadRef, true);
    const remote = { ...destination, environmentId: "remote" as ScopedThreadRef["environmentId"] };
    follow(remote);
    expect(state(remote).surfaces).toEqual([]);
    follow();
    expect(state().activeSurfaceId).toBe(origin.id);
    expect(state().maximized).toBe(true);
    expect(file()).toBe("src/file.ts");
    expect(file("/other")).toBeUndefined();
    expect(file()).toBeUndefined();

    store.activateSurface(destination, "file:src/file.ts");
    follow();
    expect(file()).toBe("src/file.ts");
    store.closeSurface(destination, "file:src/file.ts");
    store.openFile(destination, "src/file.ts");
    store.activateSurface(destination, origin.id);
    expect(file()).toBeUndefined();

    store.openFile(destination, "../secret");
    follow();
    expect(file()).toBeUndefined();
    store.openFile(destination, "src/other.ts");
    const dispose = follow();
    expect(file()).toBe("src/other.ts");
    dispose?.();
    expect(file()).toBeUndefined();
    store.activateSurface(destination, "file:src/other.ts");
    follow();
    expect(file()).toBe("src/other.ts");
    owner.unregister();
    owner.register();
    expect(file()).toBeUndefined();
    store.activateSurface(destination, "file:src/other.ts");
    follow();
    expect(state().activeSurfaceId).toBe("file:src/other.ts");
  });
});

describe("reopenClosedView", () => {
  it.each([{ relativePath: "src/app.ts", line: 18, folderTrail: undefined }])(
    "restores the captured file or folder tab at '$relativePath'",
    async ({ relativePath, line, folderTrail }) => {
      const panels = useRightPanelStore.getState();
      if (folderTrail === undefined) panels.openFile(threadRef, relativePath, line ?? undefined);
      else {
        panels.openFile(threadRef, folderTrail);
        panels.navigateFolder(threadRef, `file:${folderTrail}`, relativePath, folderTrail);
      }
      const expected =
        relativePath === ""
          ? { kind: "files", id: "files", folderTrail }
          : {
              kind: "file",
              id: `file:${relativePath}`,
              relativePath,
              revealLine: line,
              revealRequestId: expect.any(Number),
              ...(folderTrail === undefined ? {} : { folderTrail }),
            };
      const before = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      expect(before.surfaces).toEqual([expected]);
      panels.closeSurface(threadRef, expected.id);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
      ).toEqual([]);
      const entries = useClosedViewStore.getState().entries;
      expect(entries).toEqual([
        { id: expect.any(String), kind: "panel-tab", threadRef, surface: expected },
      ]);
      const openPreview = rs.fn();
      const reopened = await reopenClosedView(entries[0]!, {
        openPreview,
        workspaceAvailable: true,
      });
      expect(reopened).toBe(true);
      const state = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      expect(state.isOpen).toBe(true);
      expect(state.activeSurfaceId).toBe(expected.id);
      expect(state.surfaces).toEqual([expected]);
      expect(openPreview).not.toHaveBeenCalled();
    },
  );

  it("leaves going to the reopened view's thread to its caller, also from a workflow run", async () => {
    let shown = 0;
    using _page = {
      [Symbol.dispose]: showPanelOnPage(threadRef, () => (shown += 1)),
    };
    const reopen = (view: Parameters<typeof reopenClosedView>[0]) =>
      reopenClosedView(view, {
        openPreview: rs.fn(async () => AsyncResult.success({ ...snapshot, tabId: "new-tab" })),
        workspaceAvailable: true,
      });
    await reopen({ kind: "panel-tab", threadRef, surface: { id: "diff", kind: "diff" } });
    await reopen({ kind: "browser", threadRef, snapshot });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toHaveLength(2);
    expect(shown).toBe(0);
  });

  it("recreates a server browser tab with its saved URL, viewport, profile, zoom and appearance, then selects its new ID", async () => {
    using _runtime = rs.spyOn(previewRuntime, "previewRuntimeFor").mockReturnValue("server");
    const openPreview = rs.fn(async () => AsyncResult.success({ ...snapshot, tabId: "new-tab" }));
    const result = await reopenClosedView(
      { kind: "browser", threadRef, snapshot },
      { openPreview, workspaceAvailable: false },
    );
    expect(result).toBe(true);
    expect(openPreview).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        url: "https://example.com",
        viewport: snapshot.viewport,
        profileId: "work",
        runtime: "server",
        zoomFactor: 1.5,
        colorScheme: "dark",
      },
    });
    expect(readThreadPreviewState(threadRef).snapshot?.tabId).toBe("new-tab");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef)
        .activeSurfaceId,
    ).toBe("browser:new-tab");
  });
});

describe("planNextReopen", () => {
  const entries: ClosedViewEntry[] = [
    { id: "a", kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } },
    { id: "b", kind: "panel-tab", threadRef, surface: { kind: "files", id: "files" } },
  ];
  const known: ReopenOwnerState = {
    environmentKnown: true,
    catalogReady: true,
    ownerExists: true,
    sideChatExists: true,
    shellLive: true,
    panel: { isOpen: false, activeSurfaceId: null, surfaces: [] },
  };
  const openDiff: ThreadRightPanelState = {
    isOpen: true,
    activeSurfaceId: "diff",
    surfaces: [{ kind: "diff", id: "diff" }],
  };

  it.each([
    ["restores the newest entry", [known, known], [], "a"],
    ["drops a tab that is already open", [{ ...known, panel: openDiff }, known], ["a"], "b"],
  ] as const)("%s", (_name, owners, dropped, restored) => {
    const plan = planNextReopen(
      entries.slice(0, owners.length),
      (e) => owners[entries.indexOf(e)]!,
    );
    expect(plan.drop.map((e) => e.id)).toEqual(dropped);
    expect(plan.restore?.id ?? null).toBe(restored);
  });
});

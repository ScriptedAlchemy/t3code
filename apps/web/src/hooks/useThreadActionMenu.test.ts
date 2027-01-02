import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = rs.hoisted(() => ({
  granted: new Set<string>(),
  readEnvironment: rs.fn(),
  readProject: rs.fn(),
  effects: [] as string[],
  latestRun: null as { readonly status: string; readonly completedAt: string | null } | null,
  completed: deferred<void>(),
  show: rs.fn<
    (
      items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
      position: { x: number; y: number },
    ) => Promise<ThreadActionMenuId | null>
  >(),
}));

function recordEffect(action: string) {
  state.effects.push(action);
  state.completed.resolve();
}

rs.mock("gt-react", () => {
  const gt = actualGtReact;
  return { ...gt, useMessages: () => gt.mSource };
});
rs.mock("../components/customSnoozeDialogStore", () => ({
  requestCustomSnooze: async () => ({ snoozedUntil: "2099-01-02T00:00:00Z" }),
}));
rs.mock("../components/ThreadGroupDialog", () => ({
  joinableGroups: () => [],
  openThreadGroupDialog: rs.fn(),
  ungrouped: rs.fn(),
  useSetThreadGroups: () => rs.fn(),
}));
rs.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
rs.mock("../threadPopoutActions", () => ({ popOutThread: rs.fn() }));
rs.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: async () => recordEffect("project-settings") }),
}));
rs.mock("../state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.granted.has(environmentId),
  readEnvironmentScopeDenied: (environmentId: string) => !state.granted.has(environmentId),
}));
rs.mock("../state/entities", () => ({
  readEnvironmentCaptainsEnabled: () => false,
  readEnvironmentServerConfigLoaded: () => true,
  readEnvironmentSupportsAutoSettleOptOut: () => true,
  readProject: state.readProject,
  readThreadShell: () => ({
    id: "thread",
    environmentId: "secondary",
    projectId: "project",
    title: "Thread",
    branch: "main",
    worktreePath: null,
    lineage: { relationshipToParent: null },
    runtime: null,
    latestRun: state.latestRun,
  }),
  readProjects: () => [{ id: "project", environmentId: "secondary" }],
}));
rs.mock("../state/threadWorkspace", () => ({
  openThreadWorkspaceDialog: () => recordEffect("move-workspace"),
  canMoveThreadWorkspace: ({ environmentId }: { environmentId: string }) =>
    state.granted.has(environmentId),
}));
rs.mock("../state/threadHandoff", () => ({
  openThreadHandoffDialog: () => {},
  readCanMoveThreads: () => false,
}));
rs.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => "primary",
  readEnvironment: state.readEnvironment,
}));
rs.mock("../components/plugins/pluginScreenNavigation", () => ({ openPluginScreen: rs.fn() }));
rs.mock("../state/threads", () => ({ threadEnvironment: { updateMetadata: "metadata" } }));
rs.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => {
    recordEffect("metadata");
    return AsyncResult.success(undefined);
  },
}));
rs.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: state.show, close: () => {} },
    dialogs: {
      confirm: async () => {
        recordEffect("confirm");
        return false;
      },
    },
  }),
}));
rs.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  ...actualProjectGrouping,
  deriveLogicalProjectKeyFromSettings: () => "project",
  derivePhysicalProjectKey: () => "project",
  selectProjectGroupingSettings: () => ({}),
}));
rs.mock("../sidebarProjectGrouping", () => ({
  buildPhysicalToLogicalProjectKeyMap: () => new Map(),
}));
rs.mock("../uiStateStore", () => ({
  useUiStateStore: Object.assign(
    (select: (store: unknown) => unknown) =>
      select({
        markThreadUnread: () => recordEffect("mark-unread"),
      }),
    { getState: () => ({ threadLastVisitedAtById: {} }) },
  ),
}));
rs.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: () => state.completed.resolve() },
}));
rs.mock("../components/Sidebar.snooze", () => ({
  resolveSnoozePresets: () => [
    { id: "hour", label: "In 1 hour", whenLabel: "3 PM", snoozedUntil: "2099-01-01T00:00:00Z" },
  ],
  pickSnoozePreset: (presets: ReadonlyArray<{ readonly id: string }>, id: string) =>
    presets.find((preset) => preset.id === id),
  snoozeWakeDescription: () => "later",
}));
rs.mock("./useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: () => recordEffect("copy") }),
}));
rs.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => recordEffect("draft"),
}));
rs.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      confirmThreadDelete: true,
      confirmThreadArchive: true,
      timestampFormat: "12-hour",
    }),
}));
rs.mock("./useMoveToCaptain", () => ({
  captainRefOf: rs.fn(),
  readCaptainsFor: () => [],
  useMoveToCaptain: () => rs.fn(),
}));
rs.mock("./useThreadActions", () => ({
  canTurnThreadIntoProject: () => false,
  useThreadActions: () =>
    Object.fromEntries(
      [
        "markThreadUnread",
        "settleThread",
        "unsettleThread",
        "snoozeThread",
        "unsnoozeThread",
        "pinThread",
        "confirmAndUnpinThread",
        "archiveThread",
        "deleteThread",
      ].map((action) => [
        action,
        async () => {
          recordEffect(action === "markThreadUnread" ? "mark-unread" : action);
          return AsyncResult.success(undefined);
        },
      ]),
    ),
}));

import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import { useThreadActionMenu } from "./useThreadActionMenu";
import * as actualProjectGrouping from "@t3tools/client-runtime/state/project-grouping" with {
  rstest: "importActual",
};
import * as actualGtReact from "gt-react" with { rstest: "importActual" };

const target = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const position = { x: 10, y: 20 };
const createMenu = (options: { readonly onFind?: (threadRef: typeof target) => void } = {}) =>
  useThreadActionMenu({
    threadRef: target,
    projectCwd: "/project",
    onStartRename: () => recordEffect("rename"),
    onFind: options.onFind,
    canShareWithGuest: false,
  });

beforeEach(() => {
  state.granted = new Set(["primary"]);
  state.readEnvironment.mockReset().mockReturnValue(null);
  state.readProject.mockReset().mockReturnValue(null);
  state.effects = [];
  state.latestRun = null;
  state.completed = deferred<void>();
  state.show.mockReset().mockResolvedValue(null);
});

describe("thread menu permissions", () => {
  it("offers only environment plugin actions in scratch and archived projects", () => {
    const placements = ["thread-actions"] as const;
    const plugin: ServerFeaturePlugin = {
      pluginId: "example/notes",
      releaseId: "v1",
      hostApiVersion: "1",
      generation: "one",
      available: true,
      operations: [
        { localId: "all", version: "1", scope: "environment", access: "read" },
        { localId: "here", version: "1", scope: "project", access: "read" },
      ],
      screens: [
        { localId: "all", title: "All notes", operationId: "all", placements },
        { localId: "here", title: "Project notes", operationId: "here", placements },
      ],
    };
    state.readEnvironment.mockReturnValue({
      connection: { phase: "connected" },
      serverConfig: { scratchWorkspaceRoot: "/scratch", featurePlugins: [plugin] },
    });
    const menu = createMenu();
    const actions = () =>
      menu
        .readMenu()
        ?.items.filter(({ id }) => id.startsWith("plugin-screen:"))
        .map(({ label }) => label);
    const project = { id: "project", environmentId: "secondary", workspaceRoot: "/project" };
    state.readProject.mockReturnValue(project);
    expect(actions()).toEqual(["All notes", "Project notes"]);
    state.readProject.mockReturnValue({ ...project, workspaceRoot: "/scratch" });
    expect(actions()).toEqual(["All notes"]);
    state.readProject.mockReturnValue({ ...project, archivedAt: "2026-01-01T00:00:00Z" });
    expect(actions()).toEqual(["All notes"]);
  });

  it.each(["delete"] as const)("%s rechecks after the menu closes", async (action) => {
    state.granted.add("secondary");
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.granted.delete("secondary");
    choice.resolve(action);
    await state.completed.promise;
    expect(state.effects).toEqual([]);
  });
});

describe("thread menu settle", () => {
  it("settles through the sidebar so it can move to the next thread", async () => {
    state.granted.add("secondary");
    const settled: unknown[] = [];
    const unregister = registerSettleAndAdvance((threadRef) => {
      settled.push(threadRef);
      recordEffect("settle-and-advance");
    });
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    unregister();
    expect(state.effects).toEqual(["settle-and-advance"]);
    expect(settled).toEqual([target]);
  });

  it("settles in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["settleThread"]);
  });
});

describe("thread menu snooze", () => {
  it.each([
    ["snooze:hour", "2099-01-01T00:00:00Z"],
    ["snooze:custom", "2099-01-02T00:00:00Z"],
  ] as const)(
    "%s snoozes through the sidebar so it can move to the next thread",
    async (action, snoozedUntil) => {
      state.granted.add("secondary");
      const snoozed: unknown[] = [];
      const unregister = registerSnoozeAndAdvance((threadRef, choice) => {
        snoozed.push([threadRef, choice.snoozedUntil]);
        recordEffect("snooze-and-advance");
      });
      state.show.mockResolvedValue(action);
      createMenu().openMenu(position);
      await state.completed.promise;
      unregister();
      expect(state.effects).toEqual(["snooze-and-advance"]);
      expect(snoozed).toEqual([[target, snoozedUntil]]);
    },
  );

  it("snoozes in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("snooze:hour");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["snoozeThread"]);
  });
});

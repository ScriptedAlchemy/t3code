import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, rs } from "@rstest/core";

interface Snapshot {
  readonly projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly id: string;
    readonly workspaceRoot: string;
  }>;
  readonly catalog: {
    readonly isLoadingConnections: boolean;
    readonly hasLoadedShellSnapshot: boolean;
    readonly hasConnectingEnvironment: boolean;
    readonly connectionError: string | null;
  };
}

const harness = rs.hoisted(() => {
  const listeners = new Set<() => void>();
  const state: { snapshot: Snapshot | null } = { snapshot: null };
  return {
    state,
    set(next: Snapshot) {
      state.snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    route: { key: "thread-route", name: "Thread", params: {} as object },
    reset: () => undefined,
    checkout: rs.fn(),
    draftProjectRefs: [] as unknown[],
    // Hook results stay stable across renders, as the real hooks' are. Only
    // main's screen reads these (see the main-comparison mocks below).
    layout: { deferThreadSelectionUntil: () => undefined },
    navigation: { goBack: () => undefined },
    preventContext: { preventedRoutes: {} },
  };
});

function useSnapshot(): Snapshot {
  return useSyncExternalStore(harness.subscribe, () => harness.state.snapshot!);
}

rs.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
rs.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
rs.mock("../../components/ui/Dialog", () => ({ alert: rs.fn() }));
rs.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
rs.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useWorkspaceBackNavigation: () => () => undefined,
}));
rs.mock("./ThreadScreenHost", () => ({
  ThreadScreenFallback: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
rs.mock("./NewTaskDraftScreen", () => ({
  NewTaskDraftScreen: (props: { initialProjectRef: { branch?: string | null } }) => {
    harness.draftProjectRefs.push(props.initialProjectRef);
    return <p>draft on {props.initialProjectRef.branch}</p>;
  },
}));
rs.mock("./new-task-context-presentation", () => ({
  resolveNewTaskBranchWorktreePath: () => null,
}));
rs.mock("./new-task-flow-provider", () => ({
  useNewTaskFlow: () => harness,
}));
rs.mock("./checkout-new-task-branch", () => ({ checkoutNewTaskBranch: harness.checkout }));
// Main-comparison mocks: this screen no longer uses them, but main's screen
// did (deferThreadSelectionUntil, useAtomCommand, useNavigation). They stay so
// this test can run against main's screen and fail there for the right reason
// (a second checkout) instead of on an unmockable import.
rs.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => harness.layout,
}));
rs.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.checkout }));
rs.mock("../../state/entities", () => ({ useProjects: () => useSnapshot().projects }));
rs.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({ state: useSnapshot().catalog }),
}));
rs.mock("./use-environment-projects-loading", () => ({
  useEnvironmentProjectsLoading: () => false,
}));
rs.mock("../../state/vcs", () => ({ vcsEnvironment: { readRefs: {}, switchRef: {} } }));
rs.mock("@react-navigation/native", () => ({
  CommonActions: { goBack: () => ({ type: "GO_BACK" }) },
  createNavigationContainerRef: () => ({ current: null }),
  // Main-comparison only, like the mocks above.
  useNavigation: () => harness.navigation,
  useRoute: () => harness.route,
  usePreventRemove: () => undefined,
  usePreventRemoveContext: () => harness.preventContext,
}));

import { NewTaskDraftRouteScreen } from "./NewTaskDraftRouteScreen";

const project = { environmentId: "env-1", id: "project-1", workspaceRoot: "/repo" };
const connected: Snapshot["catalog"] = {
  isLoadingConnections: false,
  hasLoadedShellSnapshot: true,
  hasConnectingEnvironment: false,
  connectionError: null,
};

it("hands the draft screen the same project ref across re-renders", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.checkout.mockReset();
  harness.draftProjectRefs.length = 0;
  harness.checkout.mockResolvedValue(
    AsyncResult.success({ name: "other", current: true, isDefault: false, worktreePath: null }),
  );
  harness.set({ projects: [project], catalog: connected });
  const draft = { environmentId: "env-1", projectId: "project-1", branch: "other" };
  harness.route = { key: "stable-route", name: "Thread", params: { draft } };

  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() =>
    root.render(
      <NewTaskDraftRouteScreen
        route={{ key: "stable-route", name: "Thread", params: draft } as never}
      />,
    ),
  );
  await rs.waitFor(() => expect(container.textContent).toBe("draft on other"));

  // The draft screen re-applies its route project when this identity changes,
  // and that write re-renders the route; an unstable ref loops forever.
  act(() => harness.set({ projects: [{ ...project }], catalog: { ...connected } }));
  // A stable ref lets the compiled screen skip re-rendering the draft screen at all; an unstable
  // one re-renders it with a second ref.
  expect(new Set(harness.draftProjectRefs).size).toBe(1);
});

/* oxlint-disable t3code/no-mock-soup-in-tests -- The menu reads the app's project and pushes on its root stack. Which entries it has and where each opens is real. */
import * as navigationCore from "@react-navigation/core";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { act, createContext } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, rs } from "@rstest/core";

const app = rs.hoisted(() => ({
  stack: null as null | { readonly state: () => object; dispatch: (action: object) => void },
}));
rs.mock("react-native", () => ({ Keyboard: { dismiss: () => undefined } }));
rs.mock("@react-navigation/native", () => navigationCore);
rs.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: {
    getRootState: () => app.stack!.state(),
    dispatch: (action: object) => app.stack!.dispatch(action),
  },
}));
rs.mock("../../state/entities", () => ({
  useProject: () => ({ id: "p", environmentId: "env", title: "P", workspaceRoot: "/p" }),
}));
rs.mock("../layout/workspace-inspector-sheet", () => ({
  InspectorSheetContext: createContext(null),
}));

import { useThreadPluginActions } from "./useThreadPluginActions";

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("p");
const plugin = (pluginId: string, view?: true) => ({
  pluginId,
  releaseId: "1",
  hostApiVersion: "1",
  generation: "g",
  available: true,
  operations: [{ localId: "read", version: "1", scope: "project", access: "read" }],
  screens: [
    {
      localId: "screen",
      title: pluginId,
      operationId: "read",
      placements: ["sidebar"],
      ...(view && { view }),
    },
  ],
});
const config = {
  environment: { environmentId },
  featurePlugins: [plugin("world", true), plugin("plain")],
} as unknown as ServerConfig;

/** The app's root stack, moved by React Navigation's own router. */
function startStack() {
  const router = navigationCore.StackRouter({});
  const options = {
    routeNames: ["Home", "Thread", "SettingsPluginScreen"],
    routeParamList: {},
    routeGetIdList: {},
  };
  let state = router.getInitialState(options);
  const dispatch = (action: object) => {
    const next = router.getStateForAction(
      state,
      action as Parameters<typeof router.getStateForAction>[1],
      options,
    );
    state = router.getRehydratedState(next!, options);
  };
  app.stack = { state: () => state, dispatch };
  return {
    push: (name: string, params?: object) => dispatch({ type: "PUSH", payload: { name, params } }),
    routes: () =>
      state.routes.map(({ key, name, params }) => ({
        key,
        name,
        threadId: (params as { threadId?: string } | undefined)?.threadId,
      })),
  };
}

function menu(threadId: string) {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const panels: string[] = [];
  let items: ReturnType<typeof useThreadPluginActions> = [];
  const Menu = () => {
    items = useThreadPluginActions(
      config,
      "thread-actions",
      { environmentId, projectId, threadId: ThreadId.make(threadId) },
      // Both plugins have a panel too.
      (pluginId) => () => void panels.push(pluginId),
    );
    return null;
  };
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Menu />));
  onTestFinished(() => {
    act(() => root.unmount());
    rs.unstubAllGlobals();
  });
  return {
    titles: items.map(({ title }) => title),
    panels,
    press: (title: string) => items.find((item) => item.title === title)!.onPress(),
  };
}

it("opens a screen with a live view itself, with the thread, and another plugin's panel", () => {
  const stack = startStack();
  const { titles, panels, press } = menu("a");
  expect(titles).toEqual(["world", "plain"]);
  press("plain");
  expect(panels).toEqual(["plain"]);
  expect(stack.routes()).toMatchObject([{ name: "Home" }]);
  press("world");
  expect(panels).toEqual(["plain"]);
  expect(stack.routes()).toMatchObject([
    { name: "Home" },
    { name: "SettingsPluginScreen", threadId: "a" },
  ]);
});

it("hands the next thread to the live view already open, which stays mounted", () => {
  const stack = startStack();
  menu("a").press("world");
  const world = stack.routes()[1]!;
  stack.push("Thread", { threadId: "b" });
  menu("b").press("world");
  expect(stack.routes()).toEqual([stack.routes()[0], { ...world, threadId: "b" }]);
});

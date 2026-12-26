import * as navigationCore from "@react-navigation/core";
import {
  NavigationContext,
  type NavigationProp,
  type ParamListBase,
} from "@react-navigation/native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";

const mocks = rs.hoisted(() => ({
  enabled: true,
  generate: rs.fn(),
  query: {
    data: null as { run: { _tag: "Running" | "Completed" | "Failed" } | null } | null,
    isPending: false,
    error: null as string | null,
    refresh: rs.fn<() => void>(),
  },
  otherQuery: {
    data: null as { run: { _tag: "Running" | "Completed" | "Failed" } | null } | null,
    isPending: false,
    refresh: rs.fn<() => void>(),
  },
}));

// Use the shipped focus hook without importing the React Native view layer.
rs.mock("@react-navigation/native", () => ({
  NavigationContext: navigationCore.NavigationContext,
  useFocusEffect: navigationCore.useFocusEffect,
}));
rs.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "settings" ? { reviewGuidesEnabled: mocks.enabled } : true,
}));
rs.mock("../../../state/server", () => ({
  serverEnvironment: { settingsValueAtom: () => "settings" },
}));
rs.mock("../../../state/pull-requests", () => ({
  composerPullRequests: {
    reviewGuide: (target: { number: number; environmentId: string }) =>
      target.environmentId === "environment" && target.number === 1 ? 1 : 2,
    generateReviewGuide: { permissionAtom: () => "permission" },
  },
}));
rs.mock("../../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (number: number) => ({
      waiting: number === 1 ? mocks.query.isPending : mocks.otherQuery.isPending,
    }),
  },
}));
rs.mock("../../../state/query", () => ({
  useEnvironmentQuery: (number: number) => ({ ...(number === 1 ? mocks.query : mocks.otherQuery) }),
}));
rs.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.generate }));
rs.mock("../usePullRequestConnected", () => ({ usePullRequestConnected: () => true }));
rs.mock("../usePullRequestDiff", () => ({
  pullRequestTarget: (params: unknown) => params,
}));

import { useReviewGuide } from "./useReviewGuide";

function createNavigation() {
  const listeners = { focus: new Set<() => void>(), blur: new Set<() => void>() };
  let focused = true;
  return {
    value: {
      isFocused: () => focused,
      addListener: (event: keyof typeof listeners, listener: () => void) => {
        listeners[event].add(listener);
        return () => listeners[event].delete(listener);
      },
    } as unknown as NavigationProp<ParamListBase>,
    focus(next: boolean) {
      focused = next;
      act(() => {
        for (const listener of listeners[next ? "focus" : "blur"]) listener();
      });
    },
  };
}

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.enabled = true;
  mocks.generate = rs.fn().mockResolvedValue(AsyncResult.success(undefined));
  mocks.query = { data: null, isPending: false, error: null, refresh: rs.fn() };
  mocks.otherQuery = { data: null, isPending: false, refresh: rs.fn() };
  const root = createRoot(document.createElement("div"));
  const navigation = createNavigation();
  const params = {
    environmentId: "environment",
    projectId: "project",
    repository: "repo",
    number: 1,
  };
  let current: ReturnType<typeof useReviewGuide>;
  function Probe({
    number,
    environmentId,
    visible,
  }: {
    number: number;
    environmentId: string;
    visible?: boolean;
  }) {
    const state = useReviewGuide({ ...params, number, environmentId }, visible);
    useLayoutEffect(() => {
      current = state;
    });
    return null;
  }
  return {
    render(number = 1, environmentId = params.environmentId, visible?: boolean) {
      act(() =>
        root.render(
          <NavigationContext.Provider value={navigation.value}>
            <Probe number={number} environmentId={environmentId} visible={visible} />
          </NavigationContext.Provider>,
        ),
      );
    },
    get current() {
      return current;
    },
    focus: navigation.focus,
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("preserves the polling deadline across rerenders and stops polling on blur or completion", () => {
  rs.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => rs.useRealTimers() };
  using screen = setup();
  mocks.query.data = { run: { _tag: "Running" } };
  screen.render();
  expect(mocks.query.refresh).toHaveBeenCalledTimes(1);

  act(() => rs.advanceTimersByTime(4_000));
  mocks.query = { ...mocks.query, data: { run: { _tag: "Running" } } };
  screen.render();
  expect(mocks.query.refresh).toHaveBeenCalledTimes(1);
  act(() => rs.advanceTimersByTime(1_000));
  expect(mocks.query.refresh).toHaveBeenCalledTimes(2);

  mocks.query = { ...mocks.query, isPending: true };
  screen.render();
  act(() => rs.advanceTimersByTime(5_000));
  expect(mocks.query.refresh).toHaveBeenCalledTimes(2);
  mocks.query = { ...mocks.query, isPending: false };
  screen.render();
  act(() => rs.advanceTimersByTime(5_000));
  expect(mocks.query.refresh).toHaveBeenCalledTimes(3);

  screen.focus(false);
  act(() => rs.advanceTimersByTime(10_000));
  expect(mocks.query.refresh).toHaveBeenCalledTimes(3);
  screen.focus(true);
  expect(mocks.query.refresh).toHaveBeenCalledTimes(4);
  act(() => rs.advanceTimersByTime(5_000));
  expect(mocks.query.refresh).toHaveBeenCalledTimes(5);

  mocks.query = { ...mocks.query, isPending: false, data: { run: { _tag: "Completed" } } };
  screen.render();
  const refreshesOnCompletion = mocks.query.refresh.mock.calls.length;
  act(() => rs.advanceTimersByTime(10_000));
  expect(mocks.query.refresh).toHaveBeenCalledTimes(refreshesOnCompletion);
});

it("keeps disabled, completed and failed guides idle and refreshes once on reveal", () => {
  rs.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => rs.useRealTimers() };
  using screen = setup();
  mocks.enabled = false;
  screen.render();
  act(() => rs.advanceTimersByTime(5_000));
  expect(mocks.query.refresh).not.toHaveBeenCalled();
  mocks.enabled = true;
  mocks.query.data = { run: null };
  screen.render();
  expect(mocks.query.refresh).toHaveBeenCalledTimes(1);
  act(() => rs.advanceTimersByTime(10_000));
  expect(mocks.query.refresh).toHaveBeenCalledTimes(1);
  screen.render(1, "environment", false);
  mocks.query.data = { run: { _tag: "Failed" } };
  screen.render(1, "environment", false);
  expect(mocks.query.refresh).toHaveBeenCalledTimes(1);
  screen.render();
  expect(mocks.query.refresh).toHaveBeenCalledTimes(2);
  act(() => rs.advanceTimersByTime(10_000));
  expect(mocks.query.refresh).toHaveBeenCalledTimes(2);
  expect(rs.getTimerCount()).toBe(0);
});

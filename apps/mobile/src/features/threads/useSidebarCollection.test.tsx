import { expect, it, rs } from "@rstest/core";
import { previewThreads } from "@t3tools/client-runtime/thread-row-preview-threads";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";

import { sidebarCollectionPages, useSidebarCollection } from "./useSidebarCollection";

const environmentId = EnvironmentId.make("remote");
const [sample] = previewThreads({
  environmentId,
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse("2026-06-02T00:00:00.000Z"),
  random: null,
}).map(({ thread }) => thread);
const threads = ["a", "b", "c"].map((id) => ({ ...sample!, id: ThreadId.make(id), title: id }));
const key = (id: string) => `${environmentId}:${id}`;

type Result = ReturnType<typeof useSidebarCollection>;

it("shares one page per environment between lists without sharing their scope", async () => {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => rs.unstubAllGlobals() };
  const seen: Record<string, Result> = {};
  function List(props: {
    readonly name: string;
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
    readonly protectedId: string;
  }) {
    const result = useSidebarCollection({
      threads,
      environmentIds: props.environmentIds,
      protectedKeys: [key(props.protectedId)],
      unloadedSettledCounts: new Map(),
    });
    useLayoutEffect(() => {
      seen[props.name] = result;
    });
    return null;
  }
  const both = (homeShown = true, sidebarEnvironments = [environmentId]) => (
    <>
      {homeShown ? <List name="home" environmentIds={[environmentId]} protectedId="a" /> : null}
      <List name="sidebar" environmentIds={sidebarEnvironments} protectedId="b" />
    </>
  );
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(both()));

  // The home list hosts the environment's only page; the sidebar uses it too.
  expect(seen.home!.pages).toEqual([environmentId]);
  expect(seen.sidebar!.pages).toEqual([]);
  const channels = [...sidebarCollectionPages.channels(environmentId).values()];
  expect(channels).toHaveLength(2);
  // Each list's channel carries only its own protected row.
  expect(channels.map(({ threadsJson }) => JSON.parse(threadsJson).protectedKeys)).toEqual([
    [key("a")],
    [key("b")],
  ]);

  // An answer on one channel arranges only that list.
  await act(async () =>
    channels[0]!.onArrangement({
      hiddenKeys: new Set([key("c")]),
      orderedKeys: [],
      ordersRows: false,
      filtersVisibility: true,
    }),
  );
  expect(seen.home!.collection?.hiddenKeys).toEqual(new Set([key("c")]));
  expect(seen.sidebar!.collection).toBeNull();

  // When the home list leaves, the sidebar hosts the page.
  await act(async () => root.render(both(false)));
  expect(seen.sidebar!.pages).toEqual([environmentId]);
  expect(sidebarCollectionPages.channels(environmentId).size).toBe(1);

  // A list that stops showing an environment leaves its page, and nobody hosts an empty one.
  await act(async () => root.render(both(false, [])));
  expect(seen.sidebar!.pages).toEqual([]);
  expect(sidebarCollectionPages.channels(environmentId).size).toBe(0);
});

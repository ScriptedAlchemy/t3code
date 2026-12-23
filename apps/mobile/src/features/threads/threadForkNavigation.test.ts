import { expect, it, rs } from "@rstest/core";

import { watchShownPage } from "./threadForkNavigation";

type Route = { key: string; name: string; params?: object };

const navigation = rs.hoisted(() => ({ route: undefined as Route | undefined }));

rs.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: {
    isReady: () => navigation.route !== undefined,
    getCurrentRoute: () => navigation.route,
  },
}));
rs.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
rs.mock("../../state/threads", () => ({ environmentThreadShells: {} }));

const thread = (key: string, threadId: string): Route => ({
  key,
  name: "Thread",
  params: { environmentId: "env", threadId },
});

it.each([
  ["stays on the source chat", thread("detail", "source"), true],
  ["opens another chat in a new card", thread("pushed", "other"), false],
  ["picks another chat in the split-view sidebar", thread("detail", "next"), false],
])("a response fork opens only while the user %s", (_, after, stillShown) => {
  navigation.route = thread("detail", "source");
  const stillOnSourcePage = watchShownPage();
  navigation.route = after;
  expect(stillOnSourcePage()).toBe(stillShown);
});

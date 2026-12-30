import "~/index.css";

import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
} from "@t3tools/contracts/threadPullRequest";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { UiViewArrangement, UiViewCompositionProps } from "@t3tools/plugin-api/ui";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { useState } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeInstalledFeatures } from "~/federation/featurePlugins";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  publishFakeThreads,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

rs.mock("../../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    rs.requireActual<
      typeof import("../../../../../packages/client-runtime/src/connection/driver.ts")
    >("../../../../../packages/client-runtime/src/connection/driver.ts"),
    rs.requireActual<typeof import("../../../test/fakeEnvironment")>(
      "../../../test/fakeEnvironment",
    ),
    rs.requireActual<typeof import("effect/Layer")>("effect/Layer"),
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
function pullRequest(
  number: number,
  title: string,
  state: ThreadPullRequestSnapshot["state"],
  branches = { headBranch: `feature-${number}`, baseBranch: "main" },
): ThreadPullRequestLink {
  const repository = "demo/workspace";
  const date = `2026-01-${String(number).padStart(2, "0")}T00:00:00.000Z`;
  return {
    host: "github.com",
    repository,
    number,
    url: `https://github.com/${repository}/pull/${number}`,
    source: "manual",
    linkedAt: date,
    stack: null,
    snapshot: {
      title,
      state,
      isDraft: false,
      ...branches,
      updatedAt: date,
      syncedAt: date,
    },
  };
}

it("lets a plugin hide and order linked items, and shows them all when it fails", async () => {
  const thread = {
    ...threadWithHistory("linked-items", 1),
    pullRequests: [
      pullRequest(2, "Bottom of the stack", "open", { headBranch: "one", baseBranch: "main" }),
      pullRequest(3, "Top of the stack", "open", { headBranch: "two", baseBranch: "one" }),
      pullRequest(14, "Publish the release", "merged"),
      { ...pullRequest(16, "Tidy the old settings", "closed"), host: "GitHub.com" },
    ],
    issues: [
      {
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "demo/workspace",
        key: "42",
        displayKey: "#42",
        title: "Café setup",
        url: "https://github.com/demo/workspace/issues/42",
        projectId: PROJECT_ID,
        source: "manual" as const,
        linkedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  let arrange: (arrangement: UiViewArrangement | "crash") => void = () => {};
  let items: UiViewCompositionProps<"thread.linked-items">["data"]["items"] = [];
  function Arranged({ Original, data }: UiViewCompositionProps<"thread.linked-items">) {
    const [arrangement, setArrangement] = useState<UiViewArrangement | "crash">({});
    arrange = setArrangement;
    items = data.items;
    if (arrangement === "crash") throw new Error("fixture view failed");
    return <Original arrangement={arrangement} />;
  }
  const declaration = {
    kind: "view.decorator",
    surface: "thread.linked-items",
    localId: "arrange",
    order: 0,
  } as const;
  const release = {
    format: 1,
    pluginId: "example/arrange",
    releaseId: "v1",
    ...uiHostCompatibility,
    effectVersion: featureHostCompatibility.effectVersion,
    contributions: [declaration],
    artifacts: {
      web: {
        entry: `/federation/installed/${"c".repeat(64)}/web/mf-manifest.json`,
        expose: "./ui",
      },
    },
  } as const;
  const composition = await initializeInstalledFeatures(
    undefined,
    { format: 1, plugins: [{ enabled: true, release }] },
    async (entry) => ({
      uiPlugin: {
        ...entry,
        target: "web",
        contributions: [{ ...declaration, Component: Arranged }],
      },
    }),
  );
  using _ui = { [Symbol.dispose]: composition.dispose };
  using _environment = installFakeEnvironment([thread], {
    featurePlugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
        generation: "one",
        available: true,
        operations: [],
      },
    ],
  });
  using restoreSettings = new DisposableStack();
  const previous = getClientSettings();
  restoreSettings.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1300, 780);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${ref.threadId}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(page.getByText("Thread linked-items", { exact: true }).first())
    .toBeVisible();
  const read = rs.fn(() => Effect.never);
  using _summary = answerRpc(WS_METHODS.pullRequestsSummary, read);
  using _detail = answerRpc(WS_METHODS.pullRequestsDetail, read);
  await act(() => useRightPanelStore.getState().open(ref, "pull-requests"));
  const titles = thread.pullRequests.map((link) => link.snapshot?.title ?? "");
  const shown = () =>
    titles
      .flatMap((title) => {
        const link = [...document.querySelectorAll("a")].find((row) =>
          row.textContent.includes(title),
        );
        return link ? [{ title, top: link.getBoundingClientRect().top }] : [];
      })
      .toSorted((left, right) => left.top - right.top)
      .map(({ title }) => title);
  const issue = page.getByRole("link", { name: /Café setup/ });
  const sort = page.getByRole("button", { name: /^Sort pull requests/ });
  await expect.poll(shown).toHaveLength(4);
  await expect.element(sort).toBeVisible();
  expect(items.map(({ kind, repository, state }) => [kind, repository, state])).toEqual([
    ["pull-request", "demo/workspace", "open"],
    ["pull-request", "demo/workspace", "open"],
    ["pull-request", "demo/workspace", "merged"],
    ["pull-request", "demo/workspace", "closed"],
    ["issue", "demo/workspace", undefined],
  ]);
  const idOf = (title: string) => items.find((item) => item.title === title)?.id ?? "";

  await act(() =>
    arrange({
      orderedIds: ["unknown", idOf("Tidy the old settings"), idOf("Bottom of the stack")],
    }),
  );
  await expect
    .poll(shown)
    .toEqual([
      "Tidy the old settings",
      "Bottom of the stack",
      "Top of the stack",
      "Publish the release",
    ]);
  await expect.element(sort).not.toBeAttached();

  await act(() => arrange({ hiddenIds: [idOf("Publish the release"), idOf("Café setup")] }));
  await expect.poll(shown).toHaveLength(3);
  await expect.element(issue).not.toBeAttached();

  await act(() => arrange({ hiddenIds: items.map(({ id }) => id) }));
  await expect.poll(shown).toEqual([]);
  await expect.element(page.getByText("4 linked")).toBeVisible();

  const newer = pullRequest(16, "Tidy the old settings", "open");
  await act(() =>
    publishFakeThreads([
      thread,
      {
        ...threadWithHistory("also-linked", 1),
        pullRequests: [
          {
            ...newer,
            snapshot: { ...newer.snapshot!, isDraft: true, updatedAt: "2026-01-17T00:00:00.000Z" },
          },
        ],
      },
    ]),
  );
  await expect.element(page.getByText("3 open", { exact: true })).toBeVisible();
  expect(items.find((item) => item.displayKey === "#16")).toMatchObject({
    id: "github.com/demo/workspace#16",
    state: "draft",
  });
  expect(read).not.toHaveBeenCalled();

  await act(() => arrange("crash"));
  await expect.poll(shown).toHaveLength(4);
  await expect.element(issue).toBeVisible();
});

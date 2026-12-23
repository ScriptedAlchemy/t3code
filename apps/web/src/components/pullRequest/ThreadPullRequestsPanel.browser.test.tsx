import "~/index.css";

import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  IssueTrackerKind,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import * as actualPackagesClientRuntimeSrcConnectionDriver from "../../../../../packages/client-runtime/src/connection/driver.ts" with {
  rstest: "importActual",
};
import * as testFakeEnvironment from "../../../test/fakeEnvironment" with {
  rstest: "importActual",
};
import * as effectLayer from "effect/Layer" with { rstest: "importActual" };
import { within } from "@testing-library/dom";
import { pressKeys, accessibleName } from "../../../test/browserActions";

rs.mock("../../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    actualPackagesClientRuntimeSrcConnectionDriver,
    testFakeEnvironment,
    effectLayer,
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
function pullRequest(
  number: number,
  title: string,
  state: ThreadPullRequestSnapshot["state"],
  isDraft = false,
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
      isDraft,
      headBranch: `feature-${number}`,
      baseBranch: "main",
      updatedAt: date,
      syncedAt: date,
    },
  };
}

it("searches, sorts, and filters linked items and unlinks an issue", async () => {
  const thread = {
    ...threadWithHistory("linked-items", 1),
    pullRequests: [
      pullRequest(2, "Add the import screen", "open"),
      pullRequest(12, "Revise the documentation", "open", true),
      pullRequest(14, "Publish the release", "merged"),
      pullRequest(16, "Tidy the old settings", "closed"),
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
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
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
  await act(() => useRightPanelStore.getState().open(ref, "pull-requests"));
  const open = page.getByRole("link", { name: /Add the import screen/ });
  const draft = page.getByRole("link", { name: /Revise the documentation/ });
  const merged = page.getByRole("link", { name: /Publish the release/ });
  const closed = page.getByRole("link", { name: /Tidy the old settings/ });
  const issue = page
    .getByRole("region", { name: "Linked issues" })
    .getByRole("link", { name: /Café setup/ });
  await expect.element(closed).toBeVisible();

  const controls = page.getByRole("button", { name: "Sort and filter linked items" });
  await controls.click();
  await page.getByRole("menuitemradio", { name: "Title", exact: true }).click();
  await rs.waitFor(() => {
    expect(
      within(document.body)
        .getByRole("link", { name: /Add the import screen/ })
        .getBoundingClientRect().top,
    ).toBeLessThan(
      within(document.body)
        .getByRole("link", { name: /Tidy the old settings/ })
        .getBoundingClientRect().top,
    );
  });

  await page.getByRole("menuitemcheckbox", { name: "Open", exact: true }).click();
  await pressKeys("{Escape}");
  await expect.element(open).not.toBeAttached();
  await expect.element(draft).toBeVisible();
  await expect.element(merged).toBeVisible();

  const search = page.getByRole("searchbox", { name: "Search linked items" });
  await search.fill("the");
  await act(() =>
    useRightPanelStore.getState().openPullRequest(ref, {
      projectId: PROJECT_ID,
      repository: "demo/workspace",
      number: 12,
      url: "https://github.com/demo/workspace/pull/12",
    }),
  );
  await expect.element(search).not.toBeAttached();
  await page.getByRole("button", { name: "Linked items", exact: true }).click();
  await expect.element(search).toHaveValue("the");
  await expect.element(open).not.toBeAttached();
  await expect.element(draft).toBeVisible();
  await controls.click();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Title", exact: true }))
    .toHaveAttribute("aria-checked", "true");
  await pressKeys("{Escape}");

  await search.fill("cafe");
  await expect.element(issue).toBeVisible();
  await expect.element(merged).not.toBeAttached();
  await search.fill("1");
  await expect.element(draft).toBeVisible();
  await expect.element(merged).toBeVisible();
  await search.fill("PR #12");
  await expect.element(draft).toBeVisible();
  await expect.element(merged).not.toBeAttached();
  await search.fill("#2");
  await expect.element(draft).not.toBeAttached();
  await expect.element(page.getByText("No matching linked items")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect.element(open).toBeVisible();
  await expect.element(draft).toBeVisible();

  await issue.click({ button: "right" });
  const unlink = page.getByRole("menuitem", { name: "Unlink from thread" });
  await expect.element(unlink).toBeVisible();
  await pressKeys("{Escape}");
  await within(document.body)
    .getByRole("button", { name: accessibleName("Actions for #42", false) })
    .focus();
  await pressKeys("{Enter}");
  await expect.element(unlink).toBeVisible();
  await unlink.click();
  await expect.element(issue).not.toBeAttached();
  await expect.element(open).toBeVisible();
});

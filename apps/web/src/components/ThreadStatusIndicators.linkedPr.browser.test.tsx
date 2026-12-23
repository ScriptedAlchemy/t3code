import { EnvironmentId, type ThreadPullRequestLink } from "@t3tools/contracts";
import { expect, it, rs } from "@rstest/core";

import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import { ThreadRowLeadingStatus } from "./ThreadStatusIndicators";
import * as actualStateEntities from "../state/entities" with { rstest: "importActual" };

const environmentId = EnvironmentId.make("environment-test");

rs.mock(import("../state/entities"), () => ({
  ...actualStateEntities,
  useProject: () => null,
  useServerConfigs: (() =>
    new Map([
      [environmentId, { environment: { capabilities: { threadPullRequests: true } } }],
    ])) as never,
}));

it("updates palette PR status from linked snapshots without a legacy link or branch PR", async () => {
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "example/repo",
    number: 7,
    url: "https://github.com/example/repo/pull/7",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00Z",
    stack: null,
    snapshot: {
      state: "merged",
      title: "Linked change",
      headBranch: "deleted-branch",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-01-03T00:00:00Z",
    },
  };
  const row = (pullRequest: ThreadPullRequestLink) => (
    <AppAtomRegistryProvider>
      <ThreadRowLeadingStatus
        thread={makeThreadFixture({
          environmentId,
          linkedPullRequest: null,
          branchPullRequest: null,
          pullRequests: [pullRequest],
        })}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(row(link));
  await expect.element(screen.getByLabel("PR #7 - Merged: Linked change")).toBeVisible();
  await expect.element(screen.getByLabel("PR #7, status pending")).not.toBeAttached();

  await screen.rerender(row({ ...link, snapshot: null }));
  await expect.element(screen.getByLabel("PR #7, status pending")).toBeVisible();
  await expect.element(screen.getByLabel("PR #7 - Merged: Linked change")).not.toBeAttached();

  await screen.rerender(
    row({ ...link, snapshot: { ...link.snapshot!, state: "open", isDraft: true } }),
  );
  await expect.element(screen.getByLabel("PR #7 - Draft: Linked change")).toBeVisible();
  await expect.element(screen.getByLabel("PR #7, status pending")).not.toBeAttached();
});

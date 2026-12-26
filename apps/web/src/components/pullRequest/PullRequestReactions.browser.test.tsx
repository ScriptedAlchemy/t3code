import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestReaction } from "@t3tools/contracts/pullRequest";
import { expect, it, rs } from "@rstest/core";

import { render } from "../../../test/render";

const state = rs.hoisted(() => ({ send: rs.fn() }));
rs.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.send }));
rs.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: { setReaction: {} } }));

import { PullRequestReactionBar } from "./PullRequestReactions";
import { accessibleName } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

it("shows a reaction removed on the host after its toggle synced", async () => {
  state.send.mockReset();
  state.send.mockResolvedValue({ _tag: "Success", value: undefined });
  const others: PullRequestReaction = {
    content: "thumbs-up",
    count: 1,
    viewerHasReacted: false,
    actors: ["other"],
  };
  const ui = (reactions: ReadonlyArray<PullRequestReaction>) => (
    <PullRequestReactionBar
      environmentId={EnvironmentId.make("test")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      reactions={reactions}
      canReact={true}
      onRefresh={() => {}}
    />
  );
  await using screen = await render(ui([others]));
  await screen.getByRole("button", { name: "thumbs up, 1", exact: true }).click();
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  await screen.rerender(ui([{ ...others, count: 2, viewerHasReacted: true }]));
  await screen.rerender(ui([others]));
  expect(
    within(screen.container).queryAllByRole("button", {
      name: accessibleName("thumbs up, 2", true),
    }).length,
  ).toBe(0);
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 1", exact: true }))
    .toHaveAttribute("aria-pressed", "false");
});

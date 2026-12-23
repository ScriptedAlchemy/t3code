import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

const state = rs.hoisted(() => ({ detail: "", sent: [] as unknown[] }));

rs.mock(import("~/state/use-atom-command"), () => {
  const { PullRequestOperationError } = t3toolsContracts;
  const { Cause } = effect2;
  const { AsyncResult } = effectReactivity;
  return {
    useAtomCommand: (() => async (call: { readonly input: unknown }) => {
      state.sent.push(call.input);
      return AsyncResult.failure(
        Cause.fail(new PullRequestOperationError({ operation: "runAction", detail: state.detail })),
      );
    }) as never,
  };
});

import "~/index.css";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { PullRequestStackMenu } from "./PullRequestStackMenu";
import * as t3toolsContracts from "@t3tools/contracts" with { rstest: "importActual" };
import * as effect2 from "effect" with { rstest: "importActual" };
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };

function setup(detail: string) {
  state.detail = detail;
  state.sent = [];
}

const HEAD_MOVED = "The stack head moved. Refresh the stack before trying again.";

it.each([{ label: "Merge stack", detail: HEAD_MOVED, description: HEAD_MOVED }])(
  "$label refused with $detail shows $description",
  async (row) => {
    setup(row.detail);
    await using screen = await render(
      <ToastProvider>
        <PullRequestStackMenu
          environmentId={EnvironmentId.make("environment")}
          reference={{
            projectId: ProjectId.make("project"),
            repository: "owner/repository",
            number: 2,
          }}
          hostLabel="GitHub"
          terminology={sourceControlClients.get("github").changeRequest}
          stack={{
            id: "stack",
            number: 1,
            url: "https://github.com/owner/repository/stack/1",
            base: "main",
            layers: [{ number: 2, headBranch: "feature", headSha: "abc123", state: "open" }],
          }}
          canMerge
          shownHeadSha="shown"
          stale={false}
          canRebase
          canAutoMerge={false}
          preferAutoMerge={false}
          autoMergeArmed={false}
          canCancelAutoMerge={false}
          mergeMethod="squash"
          onActed={() => {}}
        />
      </ToastProvider>,
    );
    if (row.label === "Rebase stack") {
      await screen.getByRole("button", { name: "Stack 1, layer 1 of 1" }).click();
      await page.getByRole("menuitem", { name: row.label }).click();
    } else {
      await screen.getByRole("button", { name: row.label, exact: true }).click();
    }
    await page.getByRole("dialog").getByRole("button", { name: row.label, exact: true }).click();
    await expect.element(page.getByText(row.description, { exact: true })).toBeAttached();
    // The stack's own read can be ahead of the head the reader was shown; a merge lands only that one.
    expect(state.sent).toEqual([
      expect.objectContaining(
        row.label === "Merge stack"
          ? { expectedHeadSha: "shown", expectedStackHeads: [{ number: 2, headSha: "abc123" }] }
          : { action: "update-branch" },
      ),
    ]);
    if (row.label !== "Merge stack") expect(state.sent[0]).not.toHaveProperty("expectedHeadSha");
  },
);

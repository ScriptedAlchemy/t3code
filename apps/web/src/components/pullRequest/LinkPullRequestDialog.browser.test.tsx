import { within } from "@testing-library/dom";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

const linking = rs.hoisted(() => ({
  changeLink: rs.fn<(...args: unknown[]) => Promise<void>>(),
}));

rs.mock(import("~/hooks/usePullRequestLinking"), () => ({
  ...actualHooksUsePullRequestLinking,
  usePullRequestLinking: (() => ({
    mode: "multiple",
    canLink: () => true,
    changeLink: linking.changeLink,
  })) as never,
}));
rs.mock(import("~/state/entities"), () => ({
  ...actualStateEntities,
  useProjects: () => [],
}));

import { RegistryContext } from "@effect/atom-react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { LinkPullRequestDialogHost, openLinkPullRequestDialog } from "./LinkPullRequestDialog";
import * as actualHooksUsePullRequestLinking from "~/hooks/usePullRequestLinking" with {
  rstest: "importActual",
};
import * as actualStateEntities from "~/state/entities" with { rstest: "importActual" };
import { pressKeys } from "../../../test/browserActions";

const PR_URL = "https://github.com/acme/demo-app/pull/7";

const enterEvent = (init?: KeyboardEventInit) =>
  new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });

async function openDialog() {
  linking.changeLink.mockReset().mockResolvedValue(undefined);
  appAtomRegistry.reset();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => appAtomRegistry.reset());
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <LinkPullRequestDialogHost />
      </RegistryContext.Provider>,
    ),
  );
  await act(() =>
    openLinkPullRequestDialog({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
    }),
  );
  const owned = stack.move();
  return {
    ...screen,
    input: page.getByPlaceholder("Pull request URL or #42"),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("starts only one link request on repeated Enter presses while pending and retries after failure", async () => {
  await using dialog = await openDialog();
  const pending = Promise.withResolvers<void>();
  linking.changeLink.mockReturnValueOnce(pending.promise);
  await dialog.input.fill(PR_URL);

  await act(() => {
    const element = within(document.body).getByPlaceholderText("Pull request URL or #42", {
      exact: false,
    });
    element.dispatchEvent(enterEvent());
    element.dispatchEvent(enterEvent());
  });
  await pressKeys("{Enter}");

  expect(linking.changeLink).toHaveBeenCalledOnce();
  await expect.element(dialog.input).toHaveAttribute("readonly");

  await act(() => pending.reject(new Error("link failed")));
  await expect.element(page.getByText("link failed")).toBeVisible();
  await expect.element(dialog.input).not.toHaveAttribute("readonly");

  await pressKeys("{Enter}");
  expect(linking.changeLink).toHaveBeenCalledTimes(2);
  await expect.element(dialog.input).not.toBeAttached();
});

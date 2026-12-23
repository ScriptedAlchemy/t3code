import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, rs } from "@rstest/core";

const persisted = rs.hoisted(() => ({ title: "" }));
const openMenu = rs.hoisted(() => rs.fn());
rs.mock(import("../../state/session"), () => ({
  ...actualStateSession,
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
rs.mock(import("../../state/use-orchestration-command"), () => ({
  ...actualStateUseOrchestrationCommand,
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
rs.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu, closeMenu: () => {}, readMenu: () => null }),
}));

import { render } from "../../../test/render";
import { ChatHeader } from "./ChatHeader";
import * as actualStateSession from "../../state/session" with { rstest: "importActual" };
import * as actualStateUseOrchestrationCommand from "../../state/use-orchestration-command" with {
  rstest: "importActual",
};
import { pressKeys } from "../../../test/browserActions";

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        parentThreadLink={null}
        onOpenThread={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblclick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await pressKeys("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeAttached();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toBeFocused();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblclick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await pressKeys("{Enter}");
    await expect.element(screen.getByRole("textbox", { name: "Thread title" })).not.toBeAttached();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toBeFocused();
    expect(persisted.title).toBe("My edited title");
  },
);

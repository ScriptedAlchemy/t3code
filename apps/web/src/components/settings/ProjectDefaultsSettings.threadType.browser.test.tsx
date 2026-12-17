import { threadPolicyDefaultChoices } from "@t3tools/client-runtime/thread-policy-default";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { ThreadTypeSelect, ThreadTypeReset } from "./ProjectDefaultsSettings";

const declared = {
  kind: { pluginId: "example/review", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { mode: "thorough" },
};

it("offers the distribution default only where declared and shows the effective pick", async () => {
  const update = vi.fn();
  await using screen = await render(
    <ThreadTypeSelect
      choices={threadPolicyDefaultChoices([{}])}
      selection={null}
      mixed={false}
      onChange={update}
    />,
  );
  const trigger = page.getByRole("combobox", { name: "Default thread type" });
  await expect.element(trigger).toHaveTextContent("Built-in chat");
  await userEvent.click(trigger);
  await expect.element(page.getByRole("option", { name: "Built-in chat" })).toBeVisible();
  expect(page.getByRole("option", { name: "Distribution default" }).elements()).toHaveLength(0);
  await userEvent.keyboard("{Escape}");

  await screen.rerender(
    <ThreadTypeSelect
      choices={threadPolicyDefaultChoices([{ distributionThreadPolicyDefault: declared }])}
      selection="distribution"
      mixed={false}
      onChange={update}
    />,
  );
  await expect.element(trigger).toHaveTextContent("Distribution default");
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("option", { name: "Built-in chat" }));

  expect(update).toHaveBeenCalledWith(null);
});

it("shows a stored kind the server no longer offers so it can be reset", async () => {
  const update = vi.fn();
  await using _screen = await render(
    <>
      <ThreadTypeSelect
        choices={threadPolicyDefaultChoices([{}])}
        selection={declared}
        mixed={false}
        onChange={update}
      />
      <ThreadTypeReset onChange={update} />
    </>,
  );
  await expect
    .element(page.getByRole("combobox", { name: "Default thread type" }))
    .toHaveTextContent("example/review/review");
  await userEvent.click(page.getByRole("button", { name: "Reset default thread type to default" }));
  expect(update).toHaveBeenCalledWith(null);
});

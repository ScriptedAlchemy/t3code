import "../../../test/fakeConnection";
import { installFakeEnvironment } from "../../../test/fakeEnvironment";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { threadPolicyDefaultChoices } from "@t3tools/client-runtime/thread-policy-default";
import type { ThreadPolicyDefaultSelection } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { DefaultThreadTypeRow } from "./ProjectDefaultsSettings";

const declared = {
  kind: { pluginId: "example/review", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { mode: "thorough" },
};

function row(
  selection: ThreadPolicyDefaultSelection,
  project: boolean,
  offersDefault: boolean,
  update: () => void,
) {
  return (
    <AppAtomRegistryProvider>
      <DefaultThreadTypeRow
        isProjectScope={project}
        mixedThreadType={false}
        threadTypeSelection={selection}
        threadTypeChoices={threadPolicyDefaultChoices([
          offersDefault ? { distributionThreadPolicyDefault: declared } : {},
        ])}
        updateSettings={update}
      />
    </AppAtomRegistryProvider>
  );
}

it("offers the distribution default only where declared, shows the effective pick, and resets", async () => {
  using _environment = installFakeEnvironment([]);
  const update = vi.fn();
  await using screen = await render(row(null, true, false, update), {
    router: "/settings/projects",
  });
  const trigger = page.getByRole("combobox", { name: "Default thread type" });
  await expect.element(trigger).toHaveTextContent("Built-in chat");
  await userEvent.click(trigger);
  await expect.element(page.getByRole("option", { name: "Built-in chat" })).toBeVisible();
  expect(page.getByRole("option", { name: "Distribution default" }).elements()).toHaveLength(0);
  await userEvent.keyboard("{Escape}");

  await screen.rerender(row("distribution", true, true, update));
  await expect.element(trigger).toHaveTextContent("Distribution default");
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("option", { name: "Built-in chat" }));
  expect(update).toHaveBeenCalledWith({ defaultThreadPolicySelection: null });
});

it("shows a stored kind the server no longer offers so it can be reset", async () => {
  using _environment = installFakeEnvironment([]);
  const update = vi.fn();
  await using _screen = await render(row(declared, false, false, update), {
    router: "/settings/projects",
  });
  await expect
    .element(page.getByRole("combobox", { name: "Default thread type" }))
    .toHaveTextContent("example/review/review");
  await userEvent.click(page.getByRole("button", { name: "Reset default thread type to default" }));
  expect(update).toHaveBeenCalledWith({ defaultThreadPolicySelection: null });
});

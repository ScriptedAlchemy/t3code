import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettings } from "@t3tools/contracts/pluginCatalog";
import { useState } from "react";
import { expect, it } from "@rstest/core";
import { page } from "@rstest/browser";

import { render } from "../../../test/render";
import type { PluginSettingsEdit, usePluginSettings } from "./pluginCatalog";
import { PluginSettingsForm } from "./PluginSettingsForm";
import type { PluginActions } from "./usePluginActions";

const settings: PluginSettings = {
  pluginId: "example/proxy",
  fields: [
    {
      key: "servers",
      label: "Servers",
      type: "list",
      displayNameField: "name",
      testable: true,
      fields: [
        { key: "name", label: "Name", type: "text", required: true },
        { key: "key", label: "API key", type: "secret", required: true },
        { key: "token", label: "Token", type: "secret" },
      ],
    },
  ],
  values: {},
  lists: {
    servers: [
      { rowId: "home", values: { name: "Home", key: { saved: true }, token: { saved: true } } },
    ],
  },
};

/** Saves like the server, which reports a replaced key exactly as it reported the old one. */
function Host({ edits }: { readonly edits: Array<PluginSettingsEdit> }) {
  const [api] = useState<ReturnType<typeof usePluginSettings>>(() => ({
    settings,
    error: null,
    canChange: true,
    change: async (edit) => {
      edits.push(edit);
      return {
        ok: true,
        value:
          edit.action === "test"
            ? { ...settings, test: { ok: true, message: "Connected." } }
            : settings,
      };
    },
  }));
  return (
    <PluginSettingsForm
      environmentId={EnvironmentId.make("env")}
      api={api}
      active
      restartRequired={false}
      actions={{} as PluginActions}
      accountsUsing={() => []}
    />
  );
}

it("keeps a saved key unless it is replaced or removed, and forgets the test after a save", async () => {
  const edits: Array<PluginSettingsEdit> = [];
  await using _screen = await render(<Host edits={edits} />);
  const button = (name: string) => page.getByRole("button", { name, exact: true });

  await button("Test Home").click();
  await expect.element(page.getByText("Connected.")).toBeVisible();

  await button("Edit Home").click();
  for (const name of ["API key", "Token"]) {
    const field = page.getByRole("textbox", { name, exact: true });
    await field.fill("typed by mistake");
    await field.fill("");
  }
  await button("Save").click();
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  expect(edits.at(-1)).toMatchObject({ action: "updateRow", values: {} });
  expect(edits.at(-1)).not.toHaveProperty("values.key");
  expect(edits.at(-1)).not.toHaveProperty("values.token");
  await expect.element(page.getByText("Connected.")).not.toBeAttached();

  await button("Edit Home").click();
  await button("Remove the saved value").click();
  await button("Save").click();
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  expect(edits.at(-1)).toMatchObject({ action: "updateRow", values: { token: null } });
});

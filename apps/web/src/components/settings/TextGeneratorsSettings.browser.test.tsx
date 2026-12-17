import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { TextGeneratorWizard } from "./TextGeneratorsSettings";

it("includes opted-in plugin instructions when connecting a text generator", async () => {
  const checkTextGeneratorConfig = vi.fn<
    typeof import("../../textGenerators").checkTextGeneratorConfig
  >(async () => ({
    models: [{ id: "demo-model", name: "Demo model" }],
  }));
  const id = ProviderInstanceId.make("custom-fixture");
  const onSave = vi.fn();
  await using _screen = await render(
    <TextGeneratorWizard
      environmentId={EnvironmentId.make("fixture")}
      editing="new"
      providers={[]}
      generators={{}}
      newId={() => id}
      checkConfig={checkTextGeneratorConfig}
      onSave={onSave}
      onClose={() => {}}
    />,
  );
  await userEvent.click(page.getByRole("radio", { name: "Custom" }));

  const baseUrl = page.getByLabelText("Base URL");
  await userEvent.fill(
    page.getByLabelText("Instructions for plugins that request them (optional)"),
    "Keep replies brief.",
  );
  await userEvent.type(baseUrl, "http://localhost:11434/v1{Enter}");
  expect(checkTextGeneratorConfig).toHaveBeenCalledOnce();
  expect(checkTextGeneratorConfig.mock.calls[0]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ featureInstructions: "Keep replies brief." }),
    ]),
  );
  await expect
    .element(page.getByText(/localhost:11434 is connected and lists 1 model\./))
    .toBeVisible();
  expect(onSave).toHaveBeenCalledWith(
    id,
    expect.objectContaining({ featureInstructions: "Keep replies brief." }),
  );
});

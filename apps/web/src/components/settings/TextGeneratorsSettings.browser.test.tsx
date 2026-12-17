import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { serverEnvironment } from "~/state/server";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { TextGeneratorsSettings } from "./TextGeneratorsSettings";

it("includes opted-in plugin instructions when connecting a text generator", async () => {
  using checkTextGeneratorConfig = vi
    .spyOn(serverEnvironment.listTextGeneratorModels, "run")
    .mockReturnValue(Effect.succeed({ models: [{ id: "demo-model", name: "Demo model" }] }));
  await using _screen = await render(
    <TextGeneratorsSettings
      environmentId={EnvironmentId.make("local")}
      environmentLabel="This device"
      providers={[]}
      readOnly={false}
    />,
  );
  await userEvent.click(page.getByRole("button", { name: "Add generator" }));
  await userEvent.click(page.getByRole("radio", { name: "Custom" }));

  const baseUrl = page.getByLabelText("Base URL");
  await userEvent.fill(
    page.getByLabelText("Instructions for plugins that request them (optional)"),
    "Keep replies brief.",
  );
  await userEvent.type(baseUrl, "http://localhost:11434/v1{Enter}");
  expect(checkTextGeneratorConfig).toHaveBeenCalledOnce();
  expect(checkTextGeneratorConfig.mock.calls[0]![1].input.config).toMatchObject({
    featureInstructions: "Keep replies brief.",
  });
  await expect
    .element(page.getByText(/localhost:11434 is connected and lists 1 model\./))
    .toBeVisible();
});

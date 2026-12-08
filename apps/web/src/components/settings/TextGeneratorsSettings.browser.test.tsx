import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { TextGeneratorsSettings } from "./TextGeneratorsSettings";

const checkTextGeneratorConfig = vi.hoisted(() =>
  vi.fn<typeof import("../../textGenerators").checkTextGeneratorConfig>(async () => ({
    models: [{ id: "demo-model", name: "Demo model" }],
  })),
);

vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useEnvironmentSettings: () => ({
    ...DEFAULT_SERVER_SETTINGS,
    textGenerators: {
      local: {
        kind: "openaiCompatible",
        baseUrl: "http://localhost:1234/v1",
        apiKey: "",
        enabled: true,
      },
    },
  }),
  useUpdateEnvironmentSettings: () => () => {},
}));

vi.mock("../../textGenerators", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../textGenerators")>()),
  checkTextGeneratorConfig,
  useTextGeneratorModels: () =>
    AsyncResult.success(
      Array.from({ length: 9 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}` })),
    ),
}));

it("includes opted-in plugin instructions when connecting a text generator", async () => {
  checkTextGeneratorConfig.mockClear();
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
  expect(checkTextGeneratorConfig.mock.calls[0]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ featureInstructions: "Keep replies brief." }),
    ]),
  );
  await expect
    .element(page.getByText(/localhost:11434 is connected and lists 1 model\./))
    .toBeVisible();
});

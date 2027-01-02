import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ComponentProps } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import "~/index.css";

import { act, render } from "../../../test/render";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { asLocator, typeKeys, pressKeys } from "../../../test/browserActions";

rs.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

function section(props: Partial<ComponentProps<typeof ProviderModelsSection>>) {
  return (
    <ProviderModelsSection
      instanceId={ProviderInstanceId.make("claude")}
      driverKind={ProviderDriverKind.make("claude")}
      models={[]}
      customModels={[]}
      canManageCustomModels
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onChange={async () => true}
      onHiddenModelsChange={() => {}}
      onFavoriteModelsChange={() => {}}
      onToggleFavorite={() => {}}
      onModelOrderChange={() => {}}
      {...props}
    />
  );
}

it("keeps custom model drafts until they save, so a failed save can be retried", async () => {
  const saves: Array<(saved: boolean) => void> = [];
  const onChange = () => new Promise<boolean>((resolve) => saves.push(resolve));
  const kept = { slug: "kept-model", name: "kept-model", capabilities: null };
  await using screen = await render(
    section({ onChange, models: [{ ...kept, isCustom: true }], customModels: [kept] }),
  );
  const addCustomModel = screen.getByRole("button", { name: "Add custom model" });
  const input = screen.getByRole("textbox");
  const add = screen.getByRole("button", { name: "Add", exact: true });

  await asLocator(addCustomModel).click();
  await typeKeys(input, "my-model{Enter}");
  await expect.element(add).toBeDisabled();
  await pressKeys("{Enter}");
  expect(saves).toHaveLength(1);
  await act(() => saves[0]!(false));
  await expect.element(add).toBeEnabled();
  await expect.element(input).toHaveValue("my-model");

  await asLocator(add).click();
  await act(() => saves[1]!(true));
  await expect.element(input).not.toBeAttached();

  // A save the user cancelled must not close the draft opened after it.
  await asLocator(addCustomModel).click();
  await typeKeys(input, "other-model{Enter}");
  await screen.getByRole("button", { name: "Cancel" }).click();
  await asLocator(addCustomModel).click();
  await act(() => saves[2]!(true));
  await expect.element(add).toBeEnabled();

  await screen.getByRole("button", { name: "More actions for kept-model" }).click();
  await page.getByRole("menuitem", { name: "Edit name and options" }).click();
  const displayName = screen.getByRole("textbox", { name: "Display name", exact: true });
  await expect.element(displayName).toBeFocused();
  await asLocator(displayName).fill("Renamed");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  await act(() => saves[3]!(false));
  await expect.element(displayName).toHaveValue("Renamed");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  await act(() => saves[4]!(true));
  await expect.element(displayName).not.toBeAttached();
});

it("names the custom model field and links its error for screen readers", async () => {
  await using screen = await render(section({}));
  await screen.getByRole("button", { name: "Add custom model" }).click();
  const input = screen.getByRole("textbox", { name: "Model ID" });
  await expect.element(input).not.toHaveAttribute("aria-invalid", "true");

  await typeKeys(input, "{Enter}");
  await expect.element(screen.getByRole("alert")).toHaveText("Enter a model ID.");
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  await expect.element(input).toHaveAccessibleDescription("Enter a model ID.");
});

it("only cancels a custom model draft on a fresh, unmodified Escape", async () => {
  const model = { slug: "my-model", name: "my-model", capabilities: null };
  await using screen = await render(
    section({ models: [{ ...model, isCustom: true }], customModels: [model] }),
  );
  await screen.getByRole("button", { name: "More actions for my-model" }).click();
  await page.getByRole("menuitem", { name: "Edit name and options" }).click();
  const displayName = screen.getByRole("textbox", {
    name: "Display name",
    exact: true,
  });
  await displayName.fill("Renamed");
  await screen.getByRole("button", { name: "Custom option" }).click();
  const type = screen.getByRole("combobox", { name: "Option type" });
  await type.click();
  await expect.element(type).toHaveAttribute("aria-expanded", "true");

  await pressKeys("{Escape}");
  await expect.element(type).toHaveAttribute("aria-expanded", "false");
  await displayName.click();
  await displayName.dispatchEvent("keydown", { key: "Escape", repeat: true });
  await expect.element(displayName).toHaveValue("Renamed");
  await pressKeys("{Shift>}{Escape}{/Shift}");
  await expect.element(displayName).toHaveValue("Renamed");
  await pressKeys("{Escape}");
  await expect.element(displayName).not.toBeAttached();
});

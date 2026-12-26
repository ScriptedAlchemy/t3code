import { describe, expect, it, rs } from "@rstest/core";

import { render } from "../../../test/render";
import { asLocator, typeKeys, pressKeys } from "../../../test/browserActions";
import { page } from "@rstest/browser";
import { ProviderEnvironmentSection } from "./ProviderEnvironmentSection";

const savedSecret = {
  name: "FAKE_API_KEY",
  value: "",
  sensitive: true,
  valueRedacted: true,
} as const;

describe("ProviderEnvironmentSection saved secrets", () => {
  it("requires a replacement before renaming or unlocking a stored secret", async () => {
    const onChange = rs.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[savedSecret]} onChange={onChange} />,
    );
    const name = screen.getByRole("textbox", { name: "Environment variable name 1" });
    const value = screen.getByLabel("Environment variable value 1");
    const lock = screen.getByRole("button", {
      name: "Mark environment variable FAKE_API_KEY as sensitive",
    });

    await expect.element(name).toBeDisabled();
    await expect.element(lock).toBeDisabled();
    await asLocator(value).fill("unused-draft");
    await asLocator(value).clear();
    await page.keyboard.tab();
    expect(onChange).not.toHaveBeenCalled();
    await expect.element(name).toBeDisabled();
    await expect.element(lock).toBeDisabled();

    await asLocator(value).fill("fake-replacement");
    await page.keyboard.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { ...savedSecret, value: "fake-replacement", valueRedacted: false },
    ]);
    await expect.element(name).toBeEnabled();
    await expect.element(lock).toBeEnabled();
    await asLocator(name).fill("RENAMED_KEY");
    await page.keyboard.tab();
    await screen
      .getByRole("button", { name: "Mark environment variable RENAMED_KEY as sensitive" })
      .click();
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "RENAMED_KEY", value: "fake-replacement", sensitive: false, valueRedacted: false },
    ]);
    await screen.getByRole("button", { name: "Remove environment variable RENAMED_KEY" }).click();
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});

describe("ProviderEnvironmentSection failed saves", () => {
  it("keeps the edit, says it was not saved, and saves it on retry", async () => {
    const saved = { name: "BASE_URL", value: "old", sensitive: false };
    const onChange = rs.fn(async () => false);
    await using screen = await render(
      <ProviderEnvironmentSection environment={[saved]} onChange={onChange} />,
    );
    const status = screen.getByRole("status");

    await screen.getByLabel("Environment variable value 1").fill("new");
    await pressKeys("{Enter}");
    await expect.element(status).toContainText("Not saved");
    await expect.element(screen.getByLabel("Environment variable value 1")).toHaveValue("new");

    onChange.mockResolvedValue(true);
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(onChange).toHaveBeenLastCalledWith([{ ...saved, value: "new", valueRedacted: false }]);
    await expect.element(status).toContainText("Saved");
  });
});

describe("ProviderEnvironmentSection external settings writes", () => {
  it("keeps dedicated settings out of generic environment writes", async () => {
    const onChange = rs.fn();
    await using screen = await render(
      <ProviderEnvironmentSection
        environment={[{ name: "CUSTOM", value: "saved", sensitive: false }]}
        dedicatedNames={new Set(["T3CODE_PROVIDER_PREPARATION"])}
        onChange={onChange}
      />,
    );
    const name = screen.getByRole("textbox", { name: "Environment variable name 1" });
    await asLocator(name).fill("T3CODE_PROVIDER_PREPARATION");
    await page.keyboard.tab();
    await expect.element(name).toHaveAttribute("aria-invalid", "true");
    expect(onChange).not.toHaveBeenCalled();
    await asLocator(name).fill("RENAMED");
    await page.keyboard.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "RENAMED", value: "saved", sensitive: false },
    ]);
  });

  it("does not duplicate a redacted published row on the sibling reseed", async () => {
    const onChange = rs.fn();
    await using screen = await render(
      <ProviderEnvironmentSection environment={[]} onChange={onChange} />,
    );

    await screen.getByRole("button", { name: "Add variable" }).click();
    await screen.getByRole("textbox", { name: "Environment variable name 1" }).fill("STORE_ME");
    await screen.getByLabel("Environment variable value 1").fill("fake-secret");
    await page.keyboard.tab();
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "STORE_ME", value: "fake-secret", sensitive: true, valueRedacted: false },
    ]);

    await screen.getByRole("button", { name: "Add variable" }).click();
    await typeKeys(
      screen.getByRole("textbox", { name: "Environment variable name 2" }),
      "UNPUBLISHED_ONE",
    );

    // The stored secret comes back redacted, so the rows reseed without matching the echo.
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[{ name: "STORE_ME", value: "", sensitive: true, valueRedacted: true }]}
        onChange={onChange}
      />,
    );

    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 1" }))
      .toHaveValue("STORE_ME");
    await expect
      .element(screen.getByRole("textbox", { name: "Environment variable name 2" }))
      .toHaveValue("UNPUBLISHED_ONE");
  });

  it("keeps a half-typed value in its row when a variable above it is removed elsewhere", async () => {
    const onChange = rs.fn();
    const environment = [
      { name: "ALPHA", value: "1", sensitive: false },
      { name: "BETA", value: "2", sensitive: false },
      { name: "GAMMA", value: "3", sensitive: false },
    ];
    await using screen = await render(
      <ProviderEnvironmentSection environment={environment} onChange={onChange} />,
    );

    await typeKeys(screen.getByLabel("Environment variable value 2"), "X");
    await screen.rerender(
      <ProviderEnvironmentSection environment={environment.slice(1)} onChange={onChange} />,
    );

    const beta = screen.getByLabel("Environment variable value 1");
    await expect.element(beta).toHaveValue("2X");
    await expect.element(beta).toBeFocused();
    await pressKeys("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "BETA", value: "2X", sensitive: false, valueRedacted: false },
      { name: "GAMMA", value: "3", sensitive: false },
    ]);
  });

  it("does not hand a half-typed value to a variable another tab renamed to its old name", async () => {
    const onChange = rs.fn();
    await using screen = await render(
      <ProviderEnvironmentSection
        environment={[
          { name: "ALPHA", value: "1", sensitive: false },
          { name: "BETA", value: "2", sensitive: false },
        ]}
        onChange={onChange}
      />,
    );

    await screen.getByRole("textbox", { name: "Environment variable name 1" }).fill("GAMMA");
    await pressKeys("{Enter}");
    await typeKeys(screen.getByLabel("Environment variable value 1"), "X");
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[
          { name: "GAMMA", value: "1", sensitive: false },
          { name: "ALPHA", value: "2", sensitive: false },
        ]}
        onChange={onChange}
      />,
    );

    await expect.element(screen.getByLabel("Environment variable value 1")).toHaveValue("1X");
    await expect.element(screen.getByLabel("Environment variable value 2")).toHaveValue("2");
  });

  it("keeps a half-typed value on its own duplicate when another tab edits the first", async () => {
    const onChange = rs.fn();
    await using screen = await render(
      <ProviderEnvironmentSection
        environment={[
          { name: "DUP", value: "1", sensitive: false },
          { name: "DUP", value: "2", sensitive: false },
        ]}
        onChange={onChange}
      />,
    );

    await typeKeys(screen.getByLabel("Environment variable value 2"), "X");
    await screen.rerender(
      <ProviderEnvironmentSection
        environment={[
          { name: "DUP", value: "2", sensitive: false },
          { name: "DUP", value: "2", sensitive: false },
        ]}
        onChange={onChange}
      />,
    );

    await pressKeys("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith([
      { name: "DUP", value: "2", sensitive: false },
      { name: "DUP", value: "2X", sensitive: false, valueRedacted: false },
    ]);
  });
});

import { typeKeys } from "../../../test/browserActions";
import { within } from "@testing-library/dom";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AddSecretDialog } from "./AddSecretDialog";

it("masks the value until the reveal button is pressed", async () => {
  await using _screen = await render(
    <AddSecretDialog
      environmentId={EnvironmentId.make("env-1")}
      takenNames={[]}
      onAdd={rs.fn()}
      close={rs.fn()}
    />,
  );
  const value = page.getByRole("textbox", { name: "Value" });
  const toggle = page.getByRole("button", { name: "Show Value" });
  const masking = () =>
    getComputedStyle(
      within(document.body).getByRole("textbox", { name: "Value" }),
    ).getPropertyValue("-webkit-text-security");

  await typeKeys(value, "demo_only");
  expect(masking()).toBe("disc");

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  expect(masking()).toBe("none");
  await expect.element(value).toBeFocused();

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  expect(masking()).toBe("disc");
  await expect.element(value).toHaveValue("demo_only");
});

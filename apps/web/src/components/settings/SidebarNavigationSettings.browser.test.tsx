import { describe, expect, it } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";
import { asLocator, pressKeys } from "../../../test/browserActions";

const STORAGE_KEY = "t3code:hidden-navigation-entries:v1";

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("toggles entries from the menu and resets hidden entries", async () => {
    using _cleanup = withCleanHiddenEntries();
    await page.viewport(900, 600);
    await using screen = await render(<SidebarNavigationSettings />);

    const trigger = screen.getByRole("button", {
      name: "Navigation entries: Pull requests, Issues, Usage",
    });
    await expect.element(trigger).toBeVisible();
    await asLocator(trigger).click();

    const issuesItem = page.getByRole("menuitemcheckbox", { name: "Issues" });
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "true");
    await asLocator(issuesItem).click();
    await expect.element(issuesItem).toHaveAttribute("aria-checked", "false");

    await expect
      .element(screen.getByRole("button", { name: "Navigation entries: Pull requests, Usage" }))
      .toBeVisible();

    await pressKeys("{Escape}");
    const resetButton = screen.getByRole("button", { name: "Show all navigation entries" });
    await expect.element(resetButton).toBeVisible();
    await asLocator(resetButton).click();

    await expect
      .element(
        screen.getByRole("button", { name: "Navigation entries: Pull requests, Issues, Usage" }),
      )
      .toBeVisible();
    await expect.element(resetButton).not.toBeAttached();
  });
});

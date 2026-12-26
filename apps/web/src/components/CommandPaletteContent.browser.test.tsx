import "~/index.css";

import { useState } from "react";
import { describe, expect, it } from "@rstest/core";
import { page } from "@rstest/browser";

import { render } from "../../test/render";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandDialog, CommandDialogPopup, CommandItem, CommandList } from "./ui/command";

function SubmenuPalette() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent
            items={["Project A"]}
            inputProps={{
              placeholder: "Search projects",
              startAddon: (
                <button type="button" aria-label="Back">
                  Back
                </button>
              ),
            }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

function DisabledPalette(props: { readonly disabled: boolean; readonly footerAction?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent
            items={["Project A"]}
            footerTrailing={
              props.footerAction ? <button type="button">Footer action</button> : null
            }
            inputProps={{ disabled: props.disabled, placeholder: "Search projects" }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

describe("CommandPaletteContent", () => {
  it("focuses the search input, not the Back button, when it opens into a submenu", async () => {
    await using _screen = await render(<SubmenuPalette />);

    await page.getByRole("button", { name: "Open" }).click();

    await expect.element(page.getByPlaceholder("Search projects")).toBeFocused();
  });

  it("follows the search input as it is enabled and disabled, but leaves other focus alone", async () => {
    await using screen = await render(<DisabledPalette disabled />);

    await page.getByRole("button", { name: "Open" }).click();
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    const input = page.getByPlaceholder("Search projects");
    await expect.element(dialog).toBeFocused();

    await screen.rerender(<DisabledPalette disabled={false} />);
    await expect.element(input).toBeFocused();

    await screen.rerender(<DisabledPalette disabled />);
    await expect.element(dialog).toBeFocused();

    await screen.rerender(<DisabledPalette disabled footerAction />);
    const footerAction = page.getByRole("button", { name: "Footer action" });
    await footerAction.click();
    await screen.rerender(<DisabledPalette disabled={false} footerAction />);
    await expect.element(footerAction).toBeFocused();
  });
});

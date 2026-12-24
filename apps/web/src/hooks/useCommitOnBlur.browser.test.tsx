import { describe, expect, it } from "@rstest/core";

import { render } from "../../test/render";
import { DraftInput } from "../components/ui/draft-input";
import { page } from "@rstest/browser";

describe("settings draft commits", () => {
  it("preserves an external update when an untouched field loses focus", async () => {
    let saved = "~/";
    const commit = (next: string) => {
      saved = next;
    };
    await using screen = await render(<DraftInput value={saved} onCommit={commit} />);
    const input = screen.getByRole("textbox");
    await input.click();

    saved = "/projects";
    await screen.rerender(<DraftInput value={saved} onCommit={commit} />);
    await page.keyboard.tab();

    expect(saved).toBe("/projects");
  });
});

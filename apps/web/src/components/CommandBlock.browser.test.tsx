import { describe, expect, it, rs } from "@rstest/core";

import "~/index.css";
import { render } from "../../test/render";
import { CommandBlock } from "./CommandBlock";

describe("CommandBlock", () => {
  it("names the button Copied while the checkmark shows", async () => {
    const writeText = rs.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await using screen = await render(
      <CommandBlock command="curl -fsSL https://t3.codes/install.sh | sh" />,
      { router: false },
    );

    await screen.getByRole("button", { name: "Copy command" }).click();
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeAttached();
    expect(writeText).toHaveBeenCalledWith("curl -fsSL https://t3.codes/install.sh | sh");
    writeText.mockRestore();
  });
});

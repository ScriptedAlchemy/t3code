import { describe, expect, it, rs } from "@rstest/core";

import "~/index.css";
import { render } from "../../test/render";
import { DiffFilePathCopyButton } from "./DiffFilePathCopyButton";

describe("DiffFilePathCopyButton", () => {
  it("names the button Copied while the checkmark shows", async () => {
    const writeText = rs.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await using screen = await render(
      <DiffFilePathCopyButton filePath="src/index.ts" workspaceRoot={undefined} />,
      { router: false },
    );

    await screen.getByRole("button", { name: "Copy file path" }).click();
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeAttached();
    expect(writeText).toHaveBeenCalledOnce();
    writeText.mockRestore();
  });
});

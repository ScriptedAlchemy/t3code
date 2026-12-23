import { describe, expect, it, rs } from "@rstest/core";

import { render, type Screen } from "../../../test/render";
import { SecretInput } from "./SecretInput";
import { asLocator, typeKeys } from "../../../test/browserActions";

const input = (screen: Screen) => screen.container.querySelector("input")!;

async function edit(screen: Screen, value: string) {
  await asLocator(input(screen)).clear();
  if (value) await typeKeys(input(screen), value);
  await asLocator(document.body).click();
}

describe("SecretInput", () => {
  it("preserves a configured secret on empty edits and commits a replacement", async () => {
    const onCommit = rs.fn();
    await using screen = await render(<SecretInput configured value="" onCommit={onCommit} />);
    // A masked text field, so browsers and password managers do not offer to save it.
    expect(input(screen).type).toBe("text");
    expect(input(screen).autocomplete).toBe("off");

    await asLocator(input(screen)).click();
    await asLocator(document.body).click();
    expect(onCommit).not.toHaveBeenCalled();

    await edit(screen, "replacement");
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("replacement");
    expect(input(screen).value).toBe("");
  });
});

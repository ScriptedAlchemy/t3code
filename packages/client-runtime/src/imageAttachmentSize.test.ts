import { describe, expect, it } from "@rstest/core";

import { fitImageAttachmentSize } from "./imageAttachmentSize.ts";

describe("fitImageAttachmentSize", () => {
  it("scales the longest edge down to the limit", () => {
    expect(fitImageAttachmentSize({ width: 4000, height: 2000 })).toEqual({
      width: 2000,
      height: 1000,
    });
  });
});

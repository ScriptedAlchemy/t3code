import { describe, expect, it } from "@rstest/core";

import { composedFileQuoteTarget } from "./composedFileQuote.ts";

describe("composed file quote", () => {
  it("quotes the named lines from the client's own read, never past it", () => {
    const target = composedFileQuoteTarget("src/lib.ts", "one\r\ntwo\nthree", {
      startLine: 2,
      endLine: 3,
    });
    expect(target).toMatchObject({
      sectionId: "file:src/lib.ts",
      filePath: "src/lib.ts",
      startIndex: 1,
      endIndex: 2,
    });
    expect(target!.lines.slice(1, 3).map((line) => line.content)).toEqual(["two", "three"]);
    expect(composedFileQuoteTarget("src/lib.ts", "one", { startLine: 1, endLine: 2 })).toBeNull();
  });
});

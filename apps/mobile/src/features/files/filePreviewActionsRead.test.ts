import { describe, expect, it } from "@rstest/core";

import { filePreviewActionsRead } from "./filePreviewActionsRead";

const file = {
  relativePath: "src/a.ts",
  contents: "export const a = 1;\n",
  byteLength: 20,
  truncated: false,
};
const settled = { successResult: { value: file }, isPending: false, error: null };

describe("file actions read", () => {
  it("hands the plugin only a settled answer to the screen's own read", () => {
    // A cached answer from before the screen asked again may predate the file's latest save.
    expect(filePreviewActionsRead(settled, false)).toEqual({ status: "reading" });
    // While the screen's read is in flight the query holds no settled success.
    expect(
      filePreviewActionsRead({ successResult: null, isPending: true, error: null }, true),
    ).toEqual({ status: "reading" });
    expect(filePreviewActionsRead(settled, true)).toEqual({ status: "read", file });
  });

  it("reports a failed read instead of mounting what an earlier read returned", () => {
    expect(
      filePreviewActionsRead({ successResult: null, isPending: false, error: "Gone" }, true),
    ).toEqual({ status: "failed", message: "Gone" });
    // A retry in flight is not yet a failure.
    expect(
      filePreviewActionsRead({ successResult: null, isPending: true, error: "Gone" }, true),
    ).toEqual({ status: "reading" });
  });
});

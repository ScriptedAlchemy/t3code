import { describe, expect, it } from "@rstest/core";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { filePreviewActionsRead } from "./filePreviewActionsRead.ts";

const file = {
  relativePath: "src/a.ts",
  contents: "export const a = 1;\n",
  byteLength: 20,
  truncated: false,
};
const describeCause = () => "Read failed";

describe("file actions read", () => {
  it("hands the plugin only a settled answer to the screen's own read", () => {
    const cached = AsyncResult.success(file);
    // A cached answer from before the screen asked again may predate the file's latest save.
    expect(filePreviewActionsRead(cached, false, describeCause)).toEqual({ status: "reading" });
    expect(filePreviewActionsRead(AsyncResult.waiting(cached), true, describeCause)).toEqual({
      status: "reading",
    });
    expect(filePreviewActionsRead(cached, true, describeCause)).toEqual({ status: "read", file });
  });

  it("reports a failed read instead of mounting what an earlier read returned", () => {
    expect(
      filePreviewActionsRead(AsyncResult.failure(Cause.fail("gone")), true, describeCause),
    ).toEqual({ status: "failed", message: "Read failed" });
    expect(filePreviewActionsRead(AsyncResult.initial(), true, describeCause)).toEqual({
      status: "reading",
    });
  });
});

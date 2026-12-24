import { afterEach, describe, expect, it, rs } from "@rstest/core";

const native = rs.hoisted(() => ({ hideToast: rs.fn() }));
rs.mock("app-t3uikit", () => ({
  T3UIKit: class {
    showToast() {}
    hideToast() {
      native.hideToast();
    }
  },
}));
rs.mock("../../platform/native.ts", () => ({ copyText: () => {} }));
rs.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));

import { showToast } from "../../ui/uikit.ts";
import { showThreadUndoNotice } from "./threadUndoNotice.ts";

describe("showThreadUndoNotice", () => {
  afterEach(() => {
    rs.useRealTimers();
    native.hideToast.mockClear();
  });

  it("expiry does not hide a newer unrelated toast", () => {
    rs.useFakeTimers();
    showThreadUndoNotice({
      action: "Settled",
      claim: { isCurrent: () => true, finish: () => {} },
      undo: async () => {},
    });
    showToast({ message: "Copied", actionTitle: "", onAction: () => {}, onDismiss: () => {} });

    rs.advanceTimersByTime(5_000);

    expect(native.hideToast).not.toHaveBeenCalled();
  });
});

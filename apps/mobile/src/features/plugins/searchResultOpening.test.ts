import { describe, expect, it } from "@rstest/core";

import { SEARCH_SHEET_OPTIONS, searchResultOpening } from "./searchResultOpening";

describe("search result opening", () => {
  it("replaces the iOS search sheet, so the page opens in the workspace", () => {
    expect(searchResultOpening("ios")).toBe("replace");
  });

  it("pushes after Android's search card, so Back returns to the results", () => {
    expect(SEARCH_SHEET_OPTIONS.android).toBe("card");
    expect(searchResultOpening("android")).toBe("push");
  });

  it("replaces any search route Android presents as a sheet or full screen", () => {
    expect(searchResultOpening("android", { android: "sheet" })).toBe("replace");
    expect(searchResultOpening("android", { android: "fullScreen" })).toBe("replace");
  });
});

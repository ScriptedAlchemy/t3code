import { describe, expect, it, onTestFinished, rs } from "@rstest/core";

describe("git test setup", () => {
  it("starts tests without the repository selectors git exported to the run", async () => {
    onTestFinished(() => {
      rs.unstubAllEnvs();
    });
    rs.stubEnv("GIT_DIR", "/repo/.git/worktrees/wt");
    rs.stubEnv("GIT_INDEX_FILE", "/repo/.git/worktrees/wt/index");
    rs.stubEnv("GIT_EDITOR", "true");

    rs.resetModules();
    await import("./gitEnv.ts");

    expect(process.env).not.toHaveProperty("GIT_DIR");
    expect(process.env).not.toHaveProperty("GIT_INDEX_FILE");
    expect(process.env.GIT_EDITOR).toBe("true");
  });
});

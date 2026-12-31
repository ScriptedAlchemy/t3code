import { describe, expect, it } from "@rstest/core";

import {
  cleanupChangeDeletesMore,
  mayRunCleanup,
  retentionDeletesMore,
} from "./storageCleanupRules.ts";

const saved = {
  worktreeKeepWhen: "uncommitted-changes",
  worktreeAfterDays: 30,
  worktreeSettledAfterDays: null,
  worktreeOnMerge: false,
  worktreeOnDelete: true,
  worktreeUnchanged: false,
  browserArtifactsAfterDays: null,
  logsAfterDays: 14,
} as const;

// These check only the decisions; no test here asks a server to remove anything.
describe("storage cleanup rules", () => {
  it("asks first only for a change that removes more than the saved rules", () => {
    expect(cleanupChangeDeletesMore(saved, { worktreeOnMerge: true })).toBe(true);
    expect(cleanupChangeDeletesMore(saved, { worktreeOnDelete: false })).toBe(false);
    expect(cleanupChangeDeletesMore(saved, { worktreeAfterDays: 7 })).toBe(true);
    expect(cleanupChangeDeletesMore(saved, { worktreeAfterDays: 60 })).toBe(false);
    expect(cleanupChangeDeletesMore(saved, { worktreeAfterDays: null })).toBe(false);
    expect(cleanupChangeDeletesMore(saved, { browserArtifactsAfterDays: 365 })).toBe(true);
    expect(cleanupChangeDeletesMore(saved, { logsAfterDays: 30 })).toBe(false);
    expect(cleanupChangeDeletesMore(saved, { worktreeSettledAfterDays: 0 })).toBe(true);
    expect(cleanupChangeDeletesMore(saved, { worktreeKeepWhen: "tracked-changes" })).toBe(true);
    expect(cleanupChangeDeletesMore(saved, { worktreeKeepWhen: "any-local-files" })).toBe(false);
    expect(retentionDeletesMore(null, null)).toBe(false);
  });

  it("runs cleanup only with access, a rule to apply, and no run of its own going", () => {
    expect(mayRunCleanup({ canRun: true, hasRules: true, running: false })).toBe(true);
    expect(mayRunCleanup({ canRun: false, hasRules: true, running: false })).toBe(false);
    expect(mayRunCleanup({ canRun: true, hasRules: false, running: false })).toBe(false);
    expect(mayRunCleanup({ canRun: true, hasRules: true, running: true })).toBe(false);
  });
});

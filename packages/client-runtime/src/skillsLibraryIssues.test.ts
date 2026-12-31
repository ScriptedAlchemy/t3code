import { describe, expect, it } from "@rstest/core";
import type { SkillsLibraryStatus } from "@t3tools/contracts/server";
import {
  filterSkillsLibraryIssues,
  reconcileSkillsLibrary,
  skillsLibraryCanSwitch,
  skillsLibraryIssues,
  skillsLibraryIssueSummary,
  skillsLibraryNeedsRefresh,
} from "./skillsLibraryIssues.ts";

const empty: SkillsLibraryStatus = {
  libraryPath: "~/.agents/skills",
  linked: [],
  conflicts: [],
  nameMismatches: [],
};

describe("skills library issues", () => {
  it("lists every conflict and name mismatch and searches names, kinds and paths", () => {
    const status: SkillsLibraryStatus = {
      ...empty,
      conflicts: [
        { name: "review", paths: ["~/.claude/skills/review", "~/.agents/skills/review"] },
        {
          name: "deploy",
          paths: ["~/.agents/skills/deploy", "~/.agents/skills/deploy/run.sh"],
          reason: "outsideLink",
        },
      ],
      nameMismatches: [{ name: "lint", frontmatterName: "linter" }],
    };
    const issues = skillsLibraryIssues(status);
    expect(issues.map((issue) => [issue.name, issue.kind])).toEqual([
      ["review", "Copies differ"],
      ["deploy", "Link outside the skill"],
      ["lint", 'Named "linter" in SKILL.md'],
    ]);
    expect(skillsLibraryIssueSummary(status)).toBe("2 conflicts · 1 name mismatch");
    expect(skillsLibraryIssueSummary(empty)).toBeNull();
    expect(filterSkillsLibraryIssues(issues, " RUN.SH ").map((issue) => issue.name)).toEqual([
      "deploy",
    ]);
    expect(filterSkillsLibraryIssues(issues, "linter").map((issue) => issue.name)).toEqual([
      "lint",
    ]);
    expect(filterSkillsLibraryIssues(issues, "  ")).toBe(issues);
  });
});

describe("skills library switch", () => {
  const ok = { _tag: "Success" } as const;
  const refused = (problem: string) => ({ _tag: "Failure", problem }) as const;

  it("moves folders only after the switch is saved, and stops at a refused save", async () => {
    const calls: string[] = [];
    const work = (save: typeof ok | ReturnType<typeof refused>) => ({
      save: async (enabled: boolean) => {
        calls.push(`save:${enabled}`);
        return save;
      },
      refresh: async () => {
        calls.push("refresh");
        return ok;
      },
    });
    expect(await reconcileSkillsLibrary({ next: true, ...work(ok) })).toBeNull();
    expect(await reconcileSkillsLibrary({ next: false, ...work(refused("Managed")) })).toBe(
      "Managed",
    );
    expect(await reconcileSkillsLibrary(work(ok))).toBeNull();
    expect(calls).toEqual(["save:true", "refresh", "save:false", "refresh"]);
    expect(
      await reconcileSkillsLibrary({ save: async () => ok, refresh: async () => refused("Busy") }),
    ).toBe("Busy");
  });

  it("needs the write and refresh grants and no managed policy to switch", () => {
    expect(skillsLibraryCanSwitch({ canWrite: true, canRefresh: true, managed: false })).toBe(true);
    for (const denied of [
      { canWrite: false, canRefresh: true, managed: false },
      { canWrite: true, canRefresh: false, managed: false },
      { canWrite: true, canRefresh: true, managed: true },
    ])
      expect(skillsLibraryCanSwitch(denied)).toBe(false);
  });

  it("offers Refresh while on, after a failure, or while old links remain", () => {
    const linked: SkillsLibraryStatus = {
      ...empty,
      linked: [
        {
          driver: "claudeAgent" as SkillsLibraryStatus["linked"][number]["driver"],
          name: "review",
        },
      ],
    };
    expect(skillsLibraryNeedsRefresh({ enabled: false, failed: false, status: empty })).toBe(false);
    expect(skillsLibraryNeedsRefresh({ enabled: true, failed: false, status: null })).toBe(true);
    expect(skillsLibraryNeedsRefresh({ enabled: false, failed: true, status: null })).toBe(true);
    expect(skillsLibraryNeedsRefresh({ enabled: false, failed: false, status: linked })).toBe(true);
  });
});

import { part, plural } from "gt-i18n";
import type { SkillsLibraryStatus } from "@t3tools/contracts/server";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export interface SkillsLibraryIssue {
  readonly key: string;
  readonly name: string;
  readonly kind: string;
  readonly paths: readonly string[];
  readonly guidance: string;
}

export function skillsLibraryIssues(
  status: SkillsLibraryStatus,
  resolve: M = mSource,
): SkillsLibraryIssue[] {
  return [
    ...status.conflicts.map((conflict) =>
      conflict.reason === "outsideLink"
        ? {
            key: `conflict:${conflict.name}`,
            name: conflict.name,
            kind: resolve(msg("Link outside the skill")),
            paths: conflict.paths,
            guidance: resolve(
              msg(
                "The second path is a link inside the skill whose target lies outside it. Replace the link with the file before refreshing.",
              ),
            ),
          }
        : {
            key: `conflict:${conflict.name}`,
            name: conflict.name,
            kind: resolve(msg("Copies differ")),
            paths: conflict.paths,
            guidance: resolve(msg("These copies differ. Keep one copy before refreshing.")),
          },
    ),
    ...status.nameMismatches.map((mismatch) => ({
      key: `name:${mismatch.name}`,
      name: mismatch.name,
      kind: resolve(
        msg`Named "${{
          name: mismatch.frontmatterName,
        }}" in SKILL.md`,
      ),
      paths: [],
      guidance: resolve(
        msg`Some providers use the folder name and others use "${{
          name: mismatch.frontmatterName,
        }}".`,
      ),
    })),
  ];
}

export function skillsLibraryIssueSummary(
  status: SkillsLibraryStatus,
  resolve: M = mSource,
): string | null {
  const parts = [
    status.conflicts.length === 0
      ? null
      : resolve(
          msg`${plural(
            {
              count: status.conflicts.length,
            },
            {
              one: part`${{
                count: status.conflicts.length,
              }} conflict`,
              other: part`${{
                count: status.conflicts.length,
              }} conflicts`,
            },
          )}`,
        ),
    status.nameMismatches.length === 0
      ? null
      : resolve(
          msg`${plural(
            {
              count: status.nameMismatches.length,
            },
            {
              one: part`${{
                count: status.nameMismatches.length,
              }} name mismatch`,
              other: part`${{
                count: status.nameMismatches.length,
              }} name mismatches`,
            },
          )}`,
        ),
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

export function filterSkillsLibraryIssues(
  issues: readonly SkillsLibraryIssue[],
  query: string,
): readonly SkillsLibraryIssue[] {
  const needle = query.trim().toLowerCase();
  return needle
    ? issues.filter((issue) =>
        [issue.name, issue.kind, ...issue.paths].some((text) =>
          text.toLowerCase().includes(needle),
        ),
      )
    : issues;
}

/** Whether to offer Refresh: the library is on, something failed, or old shared links remain. */
export const skillsLibraryNeedsRefresh = (input: {
  readonly enabled: boolean;
  readonly failed: boolean;
  readonly status: SkillsLibraryStatus | null;
}) => input.enabled || input.failed || (input.status?.linked.length ?? 0) > 0;

/** Who may switch the library: changing it moves skill folders, so it also needs Refresh. */
export const skillsLibraryCanSwitch = (input: {
  readonly canWrite: boolean;
  readonly canRefresh: boolean;
  readonly managed: boolean;
}) => input.canWrite && input.canRefresh && !input.managed;

type Outcome =
  | { readonly _tag: "Success" }
  | { readonly _tag: "Failure"; readonly problem: string };

/**
 * Saves the switch, when given, then reconciles the shared folders. Stops at the first failure so a
 * refused save never moves folders. Resolves the problem to show, or null.
 */
export async function reconcileSkillsLibrary(work: {
  readonly next?: boolean;
  readonly save: (enabled: boolean) => Promise<Outcome>;
  readonly refresh: () => Promise<Outcome>;
}): Promise<string | null> {
  if (work.next !== undefined) {
    const saved = await work.save(work.next);
    if (saved._tag === "Failure") return saved.problem;
  }
  const refreshed = await work.refresh();
  return refreshed._tag === "Failure" ? refreshed.problem : null;
}

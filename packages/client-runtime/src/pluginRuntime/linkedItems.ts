import { threadIssueKeyOf, type ThreadIssueLink } from "@t3tools/contracts/issue";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

import { threadPullRequestKeyOf, type PullRequestListLine } from "../threadPullRequests.ts";
import type { LinkedItemsViewData, PluginRuntimeArrangement } from "./protocol.ts";

const issueId = (issue: ThreadIssueLink) => `issue:${threadIssueKeyOf(issue)}`;

/** A thread's linked pull requests and issues as the `thread.linked-items` view receives them. */
export function linkedItemsViewData({
  links,
  issues,
  statusOf,
}: {
  readonly links: ReadonlyArray<ThreadPullRequestLink>;
  readonly issues: ReadonlyArray<ThreadIssueLink>;
  readonly statusOf: (
    link: ThreadPullRequestLink,
  ) => Pick<PullRequestSummary, "title" | "state" | "isDraft"> | null;
}): LinkedItemsViewData {
  const items = [
    ...links.map((link) => {
      const status = statusOf(link);
      return {
        id: threadPullRequestKeyOf(link),
        title: status?.title ?? `${link.repository}#${link.number}`,
        kind: "pull-request" as const,
        url: link.url,
        displayKey: `#${link.number}`,
        repository: link.repository,
        ...(status && {
          state: status.state === "open" && status.isDraft ? ("draft" as const) : status.state,
        }),
      };
    }),
    ...issues.map((issue) => ({
      id: issueId(issue),
      title: issue.title,
      kind: "issue" as const,
      url: issue.url,
      displayKey: issue.displayKey,
      repository: issue.scope,
    })),
  ];
  return { items };
}

const rankOf = (ids: ReadonlyArray<string>) => {
  const ranks = new Map<string, number>();
  for (const id of ids) if (!ranks.has(id)) ranks.set(id, ranks.size);
  return (id: string) => ranks.get(id) ?? ranks.size;
};

/** A stack moves as one group, to where its first layer was ordered. Its layers keep their order. */
function orderLines<Line extends Pick<PullRequestListLine, "chainKey" | "link">>(
  lines: ReadonlyArray<Line>,
  orderedIds: ReadonlyArray<string>,
): ReadonlyArray<Line> {
  const rank = rankOf(orderedIds);
  const chainRanks = new Map<string, number>();
  for (const line of lines) {
    if (!chainRanks.has(line.chainKey))
      chainRanks.set(line.chainKey, rank(threadPullRequestKeyOf(line.link)));
  }
  return [...lines].sort(
    (left, right) => (chainRanks.get(left.chainKey) ?? 0) - (chainRanks.get(right.chainKey) ?? 0),
  );
}

/** Applies what the plugins around the linked-items view ask of its rows. */
export function arrangeLinkedItems(
  links: ReadonlyArray<ThreadPullRequestLink>,
  issues: ReadonlyArray<ThreadIssueLink>,
  arrangement: PluginRuntimeArrangement | null,
) {
  const hidden = new Set(arrangement?.hiddenIds);
  const orderedIds = arrangement?.orderedIds;
  const shownIssues =
    hidden.size === 0 ? issues : issues.filter((issue) => !hidden.has(issueId(issue)));
  const rank = orderedIds && rankOf(orderedIds);
  return {
    shownLinks:
      hidden.size === 0 ? links : links.filter((link) => !hidden.has(threadPullRequestKeyOf(link))),
    issues: rank
      ? [...shownIssues].sort((left, right) => rank(issueId(left)) - rank(issueId(right)))
      : shownIssues,
    /** The arrangement replaces the panel's own sort. */
    ordered: orderedIds !== undefined,
    orderLines: <Line extends Pick<PullRequestListLine, "chainKey" | "link">>(
      lines: ReadonlyArray<Line>,
    ) => (orderedIds ? orderLines(lines, orderedIds) : lines),
  };
}

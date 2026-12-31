import { threadIssueKeyOf, type ThreadIssueLink } from "@t3tools/contracts/issue";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

import { threadPullRequestKeyOf, type PullRequestListLine } from "../threadPullRequests.ts";
import { orderStacks, rankOf, withoutHidden } from "./linkedItemsOrder.ts";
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

/** Applies what the plugins around the linked-items view ask of its rows. */
export function arrangeLinkedItems(
  links: ReadonlyArray<ThreadPullRequestLink>,
  issues: ReadonlyArray<ThreadIssueLink>,
  arrangement: PluginRuntimeArrangement | null,
) {
  const hidden = new Set(arrangement?.hiddenIds);
  const orderedIds = arrangement?.orderedIds;
  const shownIssues = withoutHidden(issues, hidden, issueId);
  const rank = orderedIds && rankOf(orderedIds);
  return {
    shownLinks: withoutHidden(links, hidden, threadPullRequestKeyOf),
    issues: rank
      ? [...shownIssues].sort((left, right) => rank(issueId(left)) - rank(issueId(right)))
      : shownIssues,
    /** The arrangement replaces the panel's own sort. */
    ordered: orderedIds !== undefined,
    orderLines: <Line extends Pick<PullRequestListLine, "chainKey" | "link">>(
      lines: ReadonlyArray<Line>,
    ) =>
      orderedIds
        ? orderStacks(lines, orderedIds, (line) => threadPullRequestKeyOf(line.link))
        : lines,
  };
}

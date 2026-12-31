import {
  threadPullRequestKeyOf,
  type PullRequestListLine,
} from "@t3tools/client-runtime/thread-pull-requests";
import { threadIssueKeyOf, type ThreadIssueLink } from "@t3tools/contracts/issue";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  useUiViewArrangement,
  type UiViewArrangement,
  type UiViewData,
} from "@t3tools/plugin-api/ui";
import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useRef } from "react";

import { orderStacks, rankOf, withoutHidden } from "./linkedItemsOrder";

const issueId = (issue: ThreadIssueLink) => `issue:${threadIssueKeyOf(issue)}`;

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
}): UiViewData["thread.linked-items"] {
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

function arrangeLinkedItems(
  links: ReadonlyArray<ThreadPullRequestLink>,
  issues: ReadonlyArray<ThreadIssueLink>,
  arrangement: UiViewArrangement | null,
) {
  const hidden = new Set(arrangement?.hiddenIds);
  const orderedIds = arrangement?.orderedIds;
  const shownIssues = withoutHidden(issues, hidden, issueId);
  const rank = orderedIds && rankOf(orderedIds);
  return {
    shownLinks: withoutHidden(links, hidden, threadPullRequestKeyOf),
    issues: rank
      ? shownIssues.toSorted((left, right) => rank(issueId(left)) - rank(issueId(right)))
      : shownIssues,
    /** The arrangement replaces the panel's own sort. */
    ordered: orderedIds !== undefined,
    orderLines: (lines: ReadonlyArray<PullRequestListLine>) =>
      orderedIds
        ? orderStacks(lines, orderedIds, (line) => threadPullRequestKeyOf(line.link))
        : lines,
  };
}

export function useArrangedLinkedItems(
  links: ReadonlyArray<ThreadPullRequestLink>,
  issues: ReadonlyArray<ThreadIssueLink>,
) {
  const arrangement = useUiViewArrangement();
  const listRef = useRef<LegendListRef>(null);
  const revision = arrangement?.revision;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list keeps its own scroll offset when a plugin rearranges its rows
  useEffect(() => {
    if (revision !== undefined)
      void listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [revision]);
  return {
    ...arrangeLinkedItems(links, issues, arrangement),
    listRef,
  };
}

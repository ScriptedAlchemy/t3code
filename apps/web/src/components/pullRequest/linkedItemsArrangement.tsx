import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import type { PullRequestListLine } from "@t3tools/client-runtime/thread-pull-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { threadIssueKeyOf, type ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { useUiViewArrangement, type UiViewArrangement } from "@t3tools/plugin-api/ui";
import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useRef, type ReactNode } from "react";

import { useQuietThreadShell } from "~/state/entities";
import { HostViewSurface, useRegisteredView } from "../plugins/HostViewSurface";

type LinkId = Pick<ThreadPullRequestLink, "host" | "repository" | "number">;
const pullRequestId = ({ host, repository, number }: LinkId) => `${host}/${repository}#${number}`;
const issueId = (issue: ThreadIssueLink) => `issue:${threadIssueKeyOf(issue)}`;

/** Lets plugins compose the linked items panel. Without one, the panel renders as is. */
export function LinkedItemsViewSurface(props: {
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
}) {
  return useRegisteredView("thread.linked-items") ? <LinkedItemsView {...props} /> : props.children;
}

function LinkedItemsView({
  threadRef,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
}) {
  const thread = useQuietThreadShell(threadRef);
  const items = [
    ...visibleThreadPullRequests(thread?.pullRequests ?? []).map((link) => {
      const { snapshot } = link;
      return {
        id: pullRequestId(link),
        title: snapshot?.title ?? `${link.repository}#${link.number}`,
        kind: "pull-request" as const,
        url: link.url,
        displayKey: `#${link.number}`,
        repository: link.repository,
        ...(snapshot && {
          state:
            snapshot.state === "open" && snapshot.isDraft ? ("draft" as const) : snapshot.state,
        }),
      };
    }),
    ...(thread?.issues ?? []).map((issue) => ({
      id: issueId(issue),
      title: issue.title,
      kind: "issue" as const,
      url: issue.url,
      displayKey: issue.displayKey,
      repository: issue.scope,
    })),
  ];
  return (
    <HostViewSurface surface="thread.linked-items" owner={threadRef} data={{ items }}>
      {children}
    </HostViewSurface>
  );
}

const NO_LINKS: ReadonlyArray<ThreadPullRequestLink> = [];
const NO_ISSUES: ReadonlyArray<ThreadIssueLink> = [];

const rankOf = (ids: ReadonlyArray<string>) => {
  const ranks = new Map<string, number>();
  for (const id of ids) if (!ranks.has(id)) ranks.set(id, ranks.size);
  return (id: string) => ranks.get(id) ?? ranks.size;
};

/** A stack moves as one group, to where its first layer was ordered. Its layers keep their order. */
function orderLines(
  lines: ReadonlyArray<PullRequestListLine>,
  orderedIds: ReadonlyArray<string>,
): ReadonlyArray<PullRequestListLine> {
  const rank = rankOf(orderedIds);
  const chainRanks = new Map<string, number>();
  for (const line of lines) {
    if (!chainRanks.has(line.chainKey))
      chainRanks.set(line.chainKey, rank(pullRequestId(line.link)));
  }
  return lines.toSorted(
    (left, right) => (chainRanks.get(left.chainKey) ?? 0) - (chainRanks.get(right.chainKey) ?? 0),
  );
}

function arrangeLinkedItems(
  links: ReadonlyArray<ThreadPullRequestLink>,
  issues: ReadonlyArray<ThreadIssueLink>,
  arrangement: UiViewArrangement | null,
) {
  const hidden = new Set(arrangement?.hiddenIds);
  const orderedIds = arrangement?.orderedIds;
  const shownIssues =
    hidden.size === 0 ? issues : issues.filter((issue) => !hidden.has(issueId(issue)));
  const rank = orderedIds && rankOf(orderedIds);
  return {
    shownLinks:
      hidden.size === 0 ? links : links.filter((link) => !hidden.has(pullRequestId(link))),
    issues: rank
      ? shownIssues.toSorted((left, right) => rank(issueId(left)) - rank(issueId(right)))
      : shownIssues,
    /** The arrangement replaces the panel's own sort. */
    ordered: orderedIds !== undefined,
    orderLines: (lines: ReadonlyArray<PullRequestListLine>) =>
      orderedIds ? orderLines(lines, orderedIds) : lines,
  };
}

export function useArrangedLinkedItems(
  thread: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly issues?: ReadonlyArray<ThreadIssueLink> | undefined;
  } | null,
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
    ...arrangeLinkedItems(
      thread?.pullRequests ?? NO_LINKS,
      thread?.issues ?? NO_ISSUES,
      arrangement,
    ),
    listRef,
  };
}

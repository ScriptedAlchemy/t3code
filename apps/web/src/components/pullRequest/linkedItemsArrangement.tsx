import { arrangeLinkedItems } from "@t3tools/client-runtime/pluginRuntime/linkedItems";
import type { ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { useUiViewArrangement } from "@t3tools/plugin-api/ui";
import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useRef } from "react";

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

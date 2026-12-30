import type { CodeIndexTarget } from "@t3tools/client-runtime/projectCode";
import { ChevronRightIcon, WaypointsIcon } from "lucide-react";
import { T } from "gt-react";

import { useOpenCodeExplorer } from "../codeExplorer/openCodeExplorer";
import { IndexLabel, useCodeIndex } from "../files/CodeIndexBadge";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

export function ThreadCodeIndexRow(props: CodeIndexTarget) {
  const open = useOpenCodeExplorer();
  const index = useCodeIndex(props);
  if (!index) return null;
  const { environmentId, projectId, threadId } = props;
  return (
    <ThreadDetailsControl
      onClick={() => {
        if (!index.pending) index.refresh();
        open({
          environmentId,
          projectId,
          threadRef: { environmentId, threadId },
          serverThreadId: threadId,
        });
      }}
    >
      <WaypointsIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className="min-w-0 flex-1 truncate">
        <T>Code index</T>
      </span>
      {index.badge ? <IndexLabel badge={index.badge} /> : <T>Loading…</T>}
      <ChevronRightIcon aria-hidden className="size-3 text-muted-foreground" />
    </ThreadDetailsControl>
  );
}

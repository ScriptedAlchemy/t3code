import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChevronRightIcon, RefreshCwIcon, WaypointsIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { openCommandPalette } from "../../commandPaletteBus";
import { IndexLabel, useCodeIndex } from "../files/CodeIndexBadge";
import { Button } from "../ui/button";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

/** The same read-only freshness query as file previews. Opening details never builds an index. */
export function ThreadCodeIndexRow(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const inMainWindow = useOwnerWindow() === window;
  const index = useCodeIndex(props);
  if (!index) return null;
  const { badge, data, pending, refresh } = index;
  const stats = data?.index && data.index.state !== "unindexed" ? data.stats : null;
  return (
    <details className="group/index min-w-0">
      <summary
        className={cn(
          "flex h-8 cursor-pointer list-none items-center rounded-lg text-sm font-medium text-foreground/80 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
        )}
      >
        <WaypointsIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="min-w-0 flex-1 truncate">
          <T>Code index</T>
        </span>
        {badge ? <IndexLabel badge={badge} /> : <T>Loading…</T>}
        <ChevronRightIcon
          aria-hidden
          className="size-3 shrink-0 text-muted-foreground group-open/index:rotate-90"
        />
      </summary>
      <div
        data-thread-details-index-stats
        className="space-y-2 px-2.5 pt-1 pb-2 text-xs text-muted-foreground"
      >
        {badge && <p className="wrap-anywhere">{badge.detail}</p>}
        {stats && (
          <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 tabular-nums [&_dd]:text-end [&_dd]:text-foreground">
            <dt>
              <T>Files</T>
            </dt>
            <dd>{stats.files.toLocaleString()}</dd>
            <dt>
              <T>Symbols</T>
            </dt>
            <dd>{stats.nodes.toLocaleString()}</dd>
            <dt>
              <T>Code relationships</T>
            </dt>
            <dd>{stats.edges.toLocaleString()}</dd>
          </dl>
        )}
        {data?.coverage.indexedLanguages?.length ? (
          <p className="wrap-anywhere">{data.coverage.indexedLanguages.join(", ")}</p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-1">
          {inMainWindow && (
            <Button
              size="compact"
              variant="ghost-muted"
              className="min-w-0"
              onClick={() => openCommandPalette({ open: "project-search" })}
            >
              <span className="truncate">
                <T>Search Conversations and Symbols</T>
              </span>
            </Button>
          )}
          <Button
            size="compact"
            variant="ghost-muted"
            aria-label={gt`Refresh`}
            disabled={pending}
            onClick={refresh}
          >
            <RefreshCwIcon aria-hidden className="size-3.5" />
          </Button>
        </div>
      </div>
    </details>
  );
}

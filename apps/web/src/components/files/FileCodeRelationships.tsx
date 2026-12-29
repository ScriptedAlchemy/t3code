import { part, plural } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { isLikelyTestPath } from "@t3tools/shared/testPaths";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  ProjectCodeEdge,
  ProjectCodeQueryResult,
  ProjectCodeSymbol,
} from "@t3tools/contracts/projectCode";
import { useNavigate } from "@tanstack/react-router";
import { NetworkIcon } from "lucide-react";
import { useState } from "react";
import { msg, T, useMessages } from "gt-react";

import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { Button } from "~/components/ui/button";
import type { MessageResolver } from "~/i18n/messages";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadShell } from "~/state/entities";
import { projectCode } from "~/state/projectCode";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { useOpenCodeExplorer } from "../codeExplorer/openCodeExplorer";
import { CodeIndexBadge } from "./CodeIndexBadge";
import {
  CoverageNote,
  EmptyNote,
  GRADE_LABEL,
  GRADE_RANK,
  LocationRow,
  QueryState,
} from "./codeRelationshipRows";

// Each section is one bounded page; the panel is a pointer into source, not a graph browser.
const RESULT_LIMIT = 50;

type RelationMode = "callers" | "callees" | "references" | "impact" | "tests";
type Tab = "symbols" | "history";

interface Location {
  readonly key: string;
  readonly label: string;
  readonly path: string;
  readonly line: number;
  readonly detail: string | null;
  readonly isTest: boolean;
}

/** Steps from `fromId` to `toId` along the result's edges, each edge pointing user → used. */
function hopsBetween(result: ProjectCodeQueryResult, fromId: string, toId: string): number | null {
  const next = new Map<string, string>();
  for (const edge of result.edges) if (!next.has(edge.source)) next.set(edge.source, edge.target);
  let current = fromId;
  for (let hops = 1; hops <= 8; hops += 1) {
    const target = next.get(current);
    if (target === undefined) return null;
    if (target === toId) return hops;
    current = target;
  }
  return null;
}

/**
 * Callers and references are one row per use site, at the use's line when the index has it;
 * callees are one row per declaration called. Impact is one row per affected file, likely
 * tests first. Tests are the test-file symbols a usage walk reached.
 */
function relationLocations(
  mode: RelationMode,
  result: ProjectCodeQueryResult,
  selectedId: string,
  resolve: MessageResolver,
): ReadonlyArray<Location> {
  const nodes = new Map(result.nodes.map((node) => [node.id, node]));
  if (mode === "tests") {
    return (result.symbolGroups?.[0]?.tests ?? []).flatMap((id) => {
      const node = nodes.get(id);
      if (node === undefined) return [];
      const hops = hopsBetween(result, id, selectedId);
      return [
        {
          key: id,
          label: node.name,
          path: node.path,
          line: node.startLine,
          detail:
            hops === null
              ? resolve(msg("static"))
              : resolve(
                  msg`${plural(
                    {
                      count: hops,
                    },
                    {
                      one: part`${{
                        count: hops,
                      }} hop`,
                      other: part`${{
                        count: hops,
                      }} hops`,
                    },
                  )} · static`,
                ),
          isTest: true,
        },
      ];
    });
  }
  if (mode === "impact") {
    const strongest = new Map<string, ProjectCodeEdge["evidenceGrade"]>();
    for (const edge of result.edges) {
      const path = nodes.get(edge.source)?.path;
      if (path === undefined) continue;
      const current = strongest.get(path);
      if (current === undefined || GRADE_RANK[edge.evidenceGrade] < GRADE_RANK[current]) {
        strongest.set(path, edge.evidenceGrade);
      }
    }
    const byFile = new Map<string, { line: number; count: number }>();
    for (const node of result.nodes) {
      if (node.id === selectedId) continue;
      const entry = byFile.get(node.path);
      if (entry === undefined) byFile.set(node.path, { line: node.startLine, count: 1 });
      else
        byFile.set(node.path, {
          line: Math.min(entry.line, node.startLine),
          count: entry.count + 1,
        });
    }
    return [...byFile]
      .map(([path, { line, count }]) => {
        const grade = strongest.get(path);
        return {
          key: path,
          label: path,
          path,
          line,
          detail: grade
            ? resolve(
                msg`${plural(
                  {
                    count,
                  },
                  {
                    one: part`${{
                      count,
                    }} symbol`,
                    other: part`${{
                      count,
                    }} symbols`,
                  },
                )} · ${{
                  grade: resolve(GRADE_LABEL[grade]),
                }}`,
              )
            : resolve(
                msg`${plural(
                  {
                    count,
                  },
                  {
                    one: part`${{
                      count,
                    }} symbol`,
                    other: part`${{
                      count,
                    }} symbols`,
                  },
                )}`,
              ),
          isTest: isLikelyTestPath(path),
        };
      })
      .toSorted((left, right) =>
        left.isTest === right.isTest ? left.path.localeCompare(right.path) : left.isTest ? -1 : 1,
      );
  }
  const seen = new Set<string>();
  const locations: Location[] = [];
  for (const edge of result.edges) {
    const otherId = mode === "callees" ? edge.target : edge.source;
    if (otherId === selectedId) continue;
    if (mode === "callees" && edge.source !== selectedId) continue;
    const other = nodes.get(otherId);
    if (other === undefined) continue;
    const line = mode === "callees" ? other.startLine : (edge.line ?? other.startLine);
    const key = `${other.id}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({
      key,
      label: other.name,
      path: other.path,
      line,
      detail: resolve(GRADE_LABEL[edge.evidenceGrade]),
      isTest: isLikelyTestPath(other.path),
    });
  }
  return locations;
}

const EMPTY_RELATION: Record<RelationMode, string> = {
  callers: msg("No static callers found. That does not prove nothing calls it."),
  callees: msg(
    "No static callees found. Calls through values or dynamic dispatch are not tracked.",
  ),
  references: msg("No static references found. That does not prove it is unused."),
  impact: msg("No other files found in its static impact radius."),
  tests: msg("No test file reaches it within 3 static hops. That does not mean it is untested."),
};
const RELATION_MODES: ReadonlyArray<readonly [RelationMode, string]> = [
  ["callers", msg("Callers")],
  ["callees", msg("Callees")],
  ["references", msg("References")],
  ["impact", msg("Impact")],
  ["tests", msg("Tests")],
];

function RelationResults(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadRef: ScopedThreadRef;
  readonly symbol: ProjectCodeSymbol;
  readonly canQueryTests: boolean;
}) {
  const m = useMessages();
  const [mode, setMode] = useState<RelationMode>("callers");
  const symbol = {
    name: props.symbol.name,
    filePath: props.symbol.path,
    line: props.symbol.startLine,
  };
  const relation = useEnvironmentQuery(
    mode === "tests" && !props.canQueryTests
      ? null
      : projectCode.query({
          environmentId: props.environmentId,
          input: {
            projectId: props.projectId,
            threadId: props.threadRef.threadId,
            query: { operation: mode, symbol, limit: RESULT_LIMIT },
          },
        }),
    m,
  );
  const data = relation.data;
  const locations = data ? relationLocations(mode, data, props.symbol.id, m) : [];
  return (
    <div className="flex flex-col gap-1 border-t border-border/60 pt-1">
      <ToggleGroup
        aria-label={m(
          msg`Relationships of ${{
            symbol: props.symbol.name,
          }}`,
        )}
        className="mx-2"
        value={[mode]}
        onValueChange={(next) => {
          const value = RELATION_MODES.find(([candidate]) => candidate === next[0]);
          if (value) setMode(value[0]);
        }}
      >
        {RELATION_MODES.map(([value, label]) => (
          <Toggle key={value} value={value}>
            {m(label)}
          </Toggle>
        ))}
      </ToggleGroup>
      {mode === "tests" && !props.canQueryTests ? (
        <EmptyNote>{m(msg("Update the server to use tests."))}</EmptyNote>
      ) : data === null ? (
        <QueryState pending error={relation.error} onRetry={relation.refresh} />
      ) : data.selection.state === "ambiguous" ? (
        <EmptyNote>
          {m(
            msg`${{
              count: data.selection.candidates.length,
            }} symbols match this name here; the index cannot tell which one you mean.`,
          )}
        </EmptyNote>
      ) : data.selection.state === "not-found" ? (
        <EmptyNote>
          {m(msg("This symbol is no longer in the index. Refresh after saving the file."))}
        </EmptyNote>
      ) : (
        <>
          <CoverageNote coverage={data.coverage} />
          {locations.length === 0 ? (
            <EmptyNote>{m(EMPTY_RELATION[mode])}</EmptyNote>
          ) : (
            locations.map((location) => (
              <LocationRow
                key={location.key}
                label={
                  mode === "impact"
                    ? location.isTest
                      ? m(msg("test"))
                      : m(msg("file"))
                    : location.label
                }
                location={mode === "impact" ? location.path : `${location.path}:${location.line}`}
                detail={location.detail}
                onOpen={() =>
                  useRightPanelStore
                    .getState()
                    .openFile(props.threadRef, location.path, location.line)
                }
              />
            ))
          )}
        </>
      )}
    </div>
  );
}

function outlineQuery(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
  relativePath: string,
) {
  return projectCode.query({
    environmentId,
    input: {
      projectId,
      threadId,
      query: { operation: "symbols", filePath: relativePath, limit: RESULT_LIMIT },
    },
  });
}

function SymbolsTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
  readonly canQueryTests: boolean;
}) {
  const m = useMessages();
  const [selected, setSelected] = useState<ProjectCodeSymbol | null>(null);
  const openExplorer = useOpenCodeExplorer();
  const outline = useEnvironmentQuery(
    outlineQuery(
      props.environmentId,
      props.projectId,
      props.threadRef.threadId,
      props.relativePath,
    ),
    m,
  );
  const data = outline.data;
  if (data === null) return <QueryState pending error={outline.error} onRetry={outline.refresh} />;
  return (
    <>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <CoverageNote coverage={data.coverage} />
        </div>
        <Button
          variant="ghost-muted"
          size="micro"
          disabled={outline.isPending}
          onClick={outline.refresh}
        >
          <T>Refresh</T>
        </Button>
      </div>
      {data.coverage.state === "unavailable" ? null : data.nodes.length === 0 ? (
        <EmptyNote>
          {m(
            msg(
              "No indexed declarations in this file. Its language may be unsupported, or it declares nothing the index recognizes.",
            ),
          )}
        </EmptyNote>
      ) : (
        <div role="list" aria-label={m(msg("Symbols in this file"))} className="flex flex-col">
          {data.nodes.map((node) => (
            <div role="listitem" key={node.id} className="flex min-w-0 items-center gap-1">
              <div className="min-w-0 flex-1">
                <LocationRow
                  label={node.name}
                  location={m(
                    msg`${{
                      kind: node.kind,
                    }} · line ${{
                      line: node.startLine,
                    }}`,
                  )}
                  detail={node.isExported ? m(msg("exported")) : null}
                  pressed={selected?.id === node.id}
                  onOpen={() => {
                    setSelected(selected?.id === node.id ? null : node);
                    useRightPanelStore
                      .getState()
                      .openFile(props.threadRef, props.relativePath, node.startLine);
                  }}
                />
              </div>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={m(
                        msg`Open ${{
                          name: node.name,
                        }} in explorer`,
                      )}
                      onClick={() =>
                        openExplorer({
                          environmentId: props.environmentId,
                          projectId: props.projectId,
                          threadRef: props.threadRef,
                          serverThreadId: props.threadRef.threadId,
                          symbol: node,
                        })
                      }
                    />
                  }
                >
                  <NetworkIcon />
                </TooltipTrigger>
                <TooltipPopup>
                  <T>Open in explorer</T>
                </TooltipPopup>
              </Tooltip>
            </div>
          ))}
        </div>
      )}
      {selected !== null && data.nodes.some((node) => node.id === selected.id) ? (
        <RelationResults
          key={selected.id}
          environmentId={props.environmentId}
          projectId={props.projectId}
          threadRef={props.threadRef}
          symbol={selected}
          canQueryTests={props.canQueryTests}
        />
      ) : null}
    </>
  );
}

/**
 * Threads whose turn checkpoints listed this file. A checkpoint records every change in its
 * workspace, including other people's, so rows say "present at checkpoint", never "authored".
 */
function PriorWorkTab(props: {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly relativePath: string;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const history = useEnvironmentQuery(
    projectCode.fileHistory({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        threadId: props.threadId,
        path: props.relativePath,
        limit: 20,
      },
    }),
    m,
  );
  const data = history.data;
  if (data === null) {
    return (
      <QueryState
        pending
        error={history.error}
        onRetry={history.refresh}
        pendingLabel={m(msg("Reading checkpoint history…"))}
      />
    );
  }
  return (
    <div className="flex flex-col gap-1">
      {data.lineage && data.lineage.threadId === props.threadId && data.lineage.edits.length > 0 ? (
        <div className="mb-1 space-y-1 border-b border-border/60 px-2 pb-2 text-xs">
          <div className="flex flex-wrap items-center gap-1 font-medium">
            <T>Current thread</T> · <T>Lineage</T>
            {data.lineage.gaps.length ||
            data.lineage.truncated ||
            data.lineage.coverage !== "complete" ? (
              <span className="text-muted-foreground">
                <T>Partial</T>
              </span>
            ) : null}
          </div>
          <div className="flex justify-between gap-2 text-muted-foreground">
            <T>Changes</T>
            <span className="tabular-nums">
              {data.lineage.edits.length}
              {data.lineage.truncated ? "+" : null}
            </span>
          </div>
          {[...new Set(data.lineage.edits.flatMap((edit) => edit.matchedSymbols))].map((name) => (
            <div key={name} className="wrap-anywhere font-mono">
              {name}
            </div>
          ))}
        </div>
      ) : null}
      <p className="px-2 text-2xs text-muted-foreground">
        <T>
          Present at checkpoint: the file changed in that thread's workspace during a turn, by the
          agent or anyone sharing the workspace.
        </T>
      </p>
      {data.entries.length === 0 ? (
        <EmptyNote>
          {m(msg("No thread checkpoint in this project has listed this file."))}
        </EmptyNote>
      ) : (
        <div
          role="list"
          aria-label={m(msg("Threads present at checkpoints"))}
          className="flex flex-col"
        >
          {data.entries.map((entry) => (
            <div role="listitem" key={entry.threadId}>
              <LocationRow
                label={entry.title}
                location={m(
                  msg`present at ${plural(
                    {
                      count: entry.checkpoints,
                    },
                    {
                      one: part`${{
                        count: entry.checkpoints,
                      }} checkpoint`,
                      other: part`${{
                        count: entry.checkpoints,
                      }} checkpoints`,
                    },
                  )} · ${{
                    time: formatRelativeTimeLabel(entry.lastCheckpointAt, m),
                  }}`,
                )}
                detail={entry.archived ? m(msg("archived")) : null}
                onOpen={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      scopeThreadRef(props.environmentId, entry.threadId),
                    ),
                  })
                }
              />
            </div>
          ))}
        </div>
      )}
      {data.limitReached ? (
        <EmptyNote>{m(msg("Showing the 20 most recent threads."))}</EmptyNote>
      ) : null}
      {data.index.state === "catching-up" ? (
        <div className="flex items-center gap-2 px-2 text-2xs text-muted-foreground">
          <span className="min-w-0 flex-1">
            {m(
              msg`${{
                count: data.index.pendingCheckpoints,
              }} older checkpoints are not indexed yet.`,
            )}
          </span>
          <Button variant="ghost-muted" size="micro" onClick={history.refresh}>
            <T>Continue</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const TAB_LABEL: Record<Tab, string> = {
  symbols: msg("Symbols"),
  history: msg("Prior work"),
};

/**
 * On-demand code navigation for the open file. Nothing is queried until the section is
 * expanded, so indexing never delays the preview itself. Each tab is offered only when this
 * connection and server can answer it.
 */
export function FileCodeRelationships(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canQueryCode = useAtomValue(projectCode.query.permissionAtom(props.environmentId));
  const canReadThreads = useAtomValue(projectCode.fileHistory.permissionAtom(props.environmentId));
  const thread = useQuietThreadShell(props.threadRef);
  const [expanded, setExpanded] = useState(false);
  const [chosenTab, setChosenTab] = useState<Tab>("symbols");
  const capabilities = config?.environment.capabilities;
  const available: Record<Tab, boolean> = {
    symbols: capabilities?.projectCode === true && canQueryCode,
    history:
      canReadThreads &&
      (capabilities?.projectCodeFileHistory ?? capabilities?.projectCode) === true,
  };
  const tabs = (Object.keys(TAB_LABEL) as Tab[]).filter((tab) => available[tab]);
  if (thread === null || tabs.length === 0) return null;
  const tab = available[chosenTab] ? chosenTab : tabs[0]!;
  return (
    <section
      aria-label={m(msg("Code relationships"))}
      className="shrink-0 border-t border-border/60 px-1"
    >
      <CollapsibleSectionHeader
        variant="panel"
        expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        accessory={
          expanded && available.symbols ? (
            <CodeIndexBadge
              environmentId={props.environmentId}
              projectId={thread.projectId}
              threadId={thread.id}
            />
          ) : null
        }
      >
        <T>Code relationships</T>
      </CollapsibleSectionHeader>
      {expanded ? (
        <ScrollArea className="max-h-72" scrollFade>
          <div className="flex flex-col gap-1 pb-2">
            {tabs.length > 1 ? (
              <ToggleGroup
                aria-label={m(msg("Code relationship views"))}
                className="mx-2"
                value={[tab]}
                onValueChange={(next) => {
                  const value = tabs.find((candidate) => candidate === next[0]);
                  if (value) setChosenTab(value);
                }}
              >
                {tabs.map((value) => (
                  <Toggle key={value} value={value}>
                    {m(TAB_LABEL[value])}
                  </Toggle>
                ))}
              </ToggleGroup>
            ) : null}
            {tab === "symbols" ? (
              <SymbolsTab
                environmentId={props.environmentId}
                projectId={thread.projectId}
                threadRef={props.threadRef}
                relativePath={props.relativePath}
                canQueryTests={capabilities?.projectCodeTests === true}
              />
            ) : capabilities?.projectCodeFileHistory !== true ? (
              <EmptyNote>{m(msg("Update the server to use prior work."))}</EmptyNote>
            ) : (
              <PriorWorkTab
                threadId={thread.id}
                environmentId={props.environmentId}
                projectId={thread.projectId}
                relativePath={props.relativePath}
              />
            )}
          </div>
        </ScrollArea>
      ) : null}
    </section>
  );
}

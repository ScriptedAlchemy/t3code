import {
  codeIndexLabels,
  codeIndexSearch,
  codeIndexRequest,
  codeIndexSummary,
  codeIndexResults,
  type CodeIndexTarget,
} from "@t3tools/client-runtime/projectCode";
import type { ProjectCodeSymbol } from "@t3tools/contracts/projectCode";
import { T, useGT, useMessages } from "gt-react";
import { BracesIcon, FileCodeIcon, NetworkIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { projectCode } from "~/state/projectCode";
import { useEnvironmentQuery } from "~/state/query";
import { IndexLabel, useCodeIndex } from "../files/CodeIndexBadge";
import { EmptyNote, QueryState } from "../files/codeRelationshipRows";
import CodeExplorer from "./CodeExplorer";

export default function CodeIndexBrowser({
  target,
  onOpen,
  onClose,
}: {
  readonly target: CodeIndexTarget;
  readonly onOpen: (path: string, line: number) => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const inMainWindow = useOwnerWindow() === window;
  const index = useCodeIndex(target);
  const [{ mode, text, lookup, submitted }, setSearch] = useState(codeIndexSearch);
  const [focus, setFocus] = useState<ProjectCodeSymbol | null>(null);
  const search = useEnvironmentQuery(
    submitted && index ? projectCode.query(codeIndexRequest(target, submitted)) : null,
  );
  if (!index) return null;
  if (focus)
    return (
      <CodeExplorer
        onBack={() => setFocus(null)}
        environmentId={target.environmentId}
        projectId={target.projectId}
        serverThreadId={target.threadId}
        symbol={focus}
        onOpen={onOpen}
      />
    );
  const { data, badge, refresh, pending } = index;
  const summary = data && codeIndexSummary(data, m);
  const results = !search.error && search.data ? codeIndexResults(search.data, m) : null;
  const searching = search.isPending && search.data?.index?.state !== "indexing";
  return (
    <div data-code-index-overview className="flex flex-col gap-4">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!lookup || search.isPending) return;
          if (submitted) search.refresh();
          else setSearch(codeIndexSearch(mode, text, true));
        }}
      >
        <ToggleGroup
          value={[mode]}
          aria-label={m(codeIndexLabels.title)}
          onValueChange={([value]) => {
            if (value !== "symbols" && value !== "search") return;
            setSearch(codeIndexSearch(value));
          }}
        >
          <Toggle value="search">
            <BracesIcon />
            {m(codeIndexLabels.nodes)}
          </Toggle>
          <Toggle value="symbols">
            <FileCodeIcon />
            {m(codeIndexLabels.symbols)}
          </Toggle>
        </ToggleGroup>
        <div className="min-w-40 flex-1">
          <Input
            autoFocus
            aria-label={m(codeIndexLabels[mode])}
            placeholder={m(codeIndexLabels[mode])}
            maxLength={2048}
            autoCapitalize="off"
            spellCheck={false}
            value={text}
            onChange={(event) => setSearch(codeIndexSearch(mode, event.target.value))}
          />
        </div>
        <Button type="submit" disabled={!lookup || search.isPending}>
          <SearchIcon />
          <T>Search</T>
        </Button>
      </form>
      {submitted && (
        <div className="max-h-72 overflow-auto">
          <QueryState pending={searching} error={search.error} onRetry={search.refresh} />
          {!searching && results?.note && <EmptyNote>{results.note}</EmptyNote>}
          {results?.symbols.map((symbol) => (
            <button
              key={symbol.id}
              type="button"
              onClick={() => setFocus(symbol)}
              className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <NetworkIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-sm">{symbol.name}</span>
                <span dir="ltr" className="block truncate text-xs text-muted-foreground">
                  {symbol.path}:{symbol.startLine}
                </span>
              </span>
              <span className="text-xs text-muted-foreground">{symbol.kind}</span>
            </button>
          ))}
        </div>
      )}
      <div className="space-y-3 rounded-xl border border-border/70 bg-muted/15 p-4">
        <div className="flex items-center gap-2">
          {badge && <IndexLabel badge={badge} />}
          <span
            className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
            dir="ltr"
            aria-label={data?.checkoutPath}
          >
            {data?.checkoutPath ?? (pending ? gt`Loading…` : "")}
          </span>
          {summary?.commit && <code className="text-xs">{summary.commit}</code>}
          <Button
            size="compact"
            variant="ghost-muted"
            aria-label={gt`Refresh`}
            disabled={pending}
            onClick={refresh}
          >
            <RefreshCwIcon aria-hidden />
          </Button>
        </div>
        {summary && (
          <dl className="flex flex-wrap gap-x-10 gap-y-2 tabular-nums">
            {summary.metrics.map(({ label, value }) => (
              <div key={label}>
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="text-lg font-medium">{value}</dd>
              </div>
            ))}
          </dl>
        )}
        {summary?.languages && <p className="text-xs text-muted-foreground">{summary.languages}</p>}
        {badge && <p className="text-xs text-muted-foreground">{badge.detail}</p>}
        {summary?.changedPaths.length ? (
          <div className="flex flex-col items-start">
            {summary.changedPaths.map((path) => (
              <Button
                size="compact"
                className="max-w-full"
                variant="ghost-muted"
                key={path}
                onClick={() => setSearch(codeIndexSearch("symbols", path, true))}
              >
                <FileCodeIcon />
                <span className="truncate" dir="ltr">
                  {path}
                </span>
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {inMainWindow && (
        <div>
          <Button
            size="compact"
            variant="ghost-muted"
            onClick={() => {
              onClose();
              openCommandPalette({ open: "project-search" });
            }}
          >
            <SearchIcon />
            <T>Search Conversations and Symbols</T>
          </Button>
        </div>
      )}
    </div>
  );
}

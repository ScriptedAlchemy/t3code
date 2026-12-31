import { part, plural } from "gt-i18n";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectCodeQuery,
  ProjectCodeQueryResult,
  ProjectCodeSymbol,
  ProjectCodeError,
  ProjectCodeIndexInfo,
  ProjectCodePluginFailure,
  ProjectCodeQueryInput,
  ProjectFileHistoryInput,
} from "@t3tools/contracts/projectCode";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ServerConfig } from "@t3tools/contracts/server";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type Marked, translatableError, translatableMessage } from "../errors/translatable.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  EnvironmentRpcUnavailableError,
  getInitialServerConfig,
  requestGuarded,
} from "../rpc/client.ts";
import { createEnvironmentGuardedRpcQueryAtomFamily } from "../state/runtime.ts";

const isAnalysisFailure = (
  error: unknown,
): error is Extract<ProjectCodeError, { readonly _tag: "analysis-failed" }> =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "analysis-failed";

const requireProjectCode = Effect.fn("ProjectCode.requireCapability")(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const config = yield* getInitialServerConfig();
  if (config.environment.capabilities.projectCode !== true) {
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: supervisor.target.environmentId,
      ...translatableMessage(msg("Code search is not available on this server.")),
    });
  }
});

const pluginFailureMessage = (plugin: string, failure: ProjectCodePluginFailure): Marked => {
  switch (failure) {
    case "timed-out":
      return msg`Code search with ${{ plugin }} took too long. The computer may be busy. Try again.`;
    case "too-large":
      return msg`Code search with ${{ plugin }} found too much to return at once. Try a narrower search.`;
    case "not-installed":
      return plugin
        ? msg`The selected code search plugin ${{ plugin }} is not installed on this server. Check Settings → Plugins.`
        : msg(
            "No code search plugin is selected. Choose one in Settings → Plugins, then restart the server.",
          );
    case "not-running":
      return msg`This server is set to search code with ${{ plugin }}, which is not running. It may be disabled.`;
    case "no-code-query":
      return msg`This server is set to search code with ${{ plugin }}, which does not support code search.`;
    case "thread-unavailable":
      return msg`Code search with ${{ plugin }} cannot read this thread. It may be archived.`;
    case "plugin-error":
      return msg`Code search with ${{ plugin }} failed.`;
  }
};

/** Wire failures are tagged data, which every view shows as a generic error. */
function projectCodeFailure<E>(error: E | ProjectCodeError) {
  if (!isAnalysisFailure(error)) return error;
  if (error.settingsProblem)
    return Object.assign(new Error(error.settingsProblem), {
      pluginFailure: "unavailable" as const,
    });
  return error.plugin
    ? Object.assign(
        translatableError(pluginFailureMessage(error.plugin.id, error.plugin.failure)),
        { pluginFailure: error.plugin.failure },
      )
    : error;
}

export const needsCodePlugin = (failure: unknown): boolean =>
  failure instanceof Error &&
  "pluginFailure" in failure &&
  failure.pluginFailure === "not-installed";

const queryProjectCode = Effect.fn("ProjectCode.request")(function* (input: ProjectCodeQueryInput) {
  yield* requireProjectCode();
  return yield* requestGuarded(WS_METHODS.projectCodeQuery, input).pipe(
    Effect.mapError(projectCodeFailure),
  );
});

// Reading a large checkout takes a few rounds. Far more means that it never settles.
const MAX_SEARCH_ROUNDS = 12;

/** A search can answer before every file is read. Shows that answer and asks for the rest. */
const searchProjectCode = Effect.fn("ProjectCode.search")(function* (
  input: ProjectCodeQueryInput,
  emit: (value: ProjectCodeQueryResult) => Effect.Effect<void>,
  isLatest: () => boolean,
) {
  let answer = yield* queryProjectCode(input);
  if (input.query.operation !== "search") return answer;
  for (let round = 1; answer.index?.state === "indexing" && round < MAX_SEARCH_ROUNDS; round++) {
    yield* emit(answer);
    if (!isLatest()) break;
    // A failure here only means that the rest is missing, so the matches so far stay.
    const next = yield* Effect.option(queryProjectCode(input));
    if (Option.isNone(next)) break;
    answer = next.value;
  }
  return answer;
});

export function createProjectCodeAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // The server answers one question at a time, so an older search must not hold up a newer one.
  let latestSearch: ProjectCodeQueryInput | undefined;
  const freshness = createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
    label: "project-code:freshness",
    tag: WS_METHODS.projectCodeQuery,
    staleTimeMs: 30_000,
    execute: queryProjectCode,
  });
  return {
    freshness,
    query: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:query",
      tag: WS_METHODS.projectCodeQuery,
      staleTimeMs: 0,
      execute: Effect.fn("ProjectCode.query")(function* (input: ProjectCodeQueryInput, emit) {
        if (input.query.operation === "search") latestSearch = input;
        const result = yield* searchProjectCode(input, emit, () => latestSearch === input);
        if (result.index && input.query.operation !== "freshness") {
          const registry = yield* AtomRegistry.AtomRegistry;
          const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const badge = freshness({
            environmentId: target.environmentId,
            input: { ...input, query: { operation: "freshness" } },
          });
          // A query can index a single file. Only freshness measures the whole checkout.
          if (registry.getNodes().has(badge)) {
            const previous = registry.get(badge);
            if (
              !AsyncResult.isSuccess(previous) ||
              previous.value.index?.generation !== result.index.generation
            )
              registry.refresh(badge);
          }
        }
        return result;
      }),
    }),
    fileHistory: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "project-code:file-history",
      tag: WS_METHODS.projectCodeFileHistory,
      staleTimeMs: 0,
      execute: (input: ProjectFileHistoryInput) =>
        requestGuarded(WS_METHODS.projectCodeFileHistory, input),
    }),
  };
}

export type ProjectCodeIndexBadge = {
  readonly label: string;
  readonly tone: "ok" | "warn" | "muted";
  readonly detail: string;
};

/**
 * The plain-text badge every client shows for an index. Stale names the commit the index was
 * built at when HEAD has moved since, otherwise how many files changed under it.
 */
export function projectCodeIndexBadge(
  index: ProjectCodeIndexInfo | undefined,
  resolve: M = mSource,
): ProjectCodeIndexBadge {
  if (index === undefined) {
    return {
      label: resolve(msg("Unavailable")),
      tone: "muted",
      detail: resolve(msg("This server does not report index freshness.")),
    };
  }
  const indexedAt = index.indexedCommit === null ? null : index.indexedCommit.slice(0, 7);
  switch (index.state) {
    case "ready":
      return {
        label: resolve(msg("Ready")),
        tone: "ok",
        detail:
          indexedAt === null
            ? resolve(
                msg`Index generation ${{
                  generation: index.generation,
                }} matches the checkout.`,
              )
            : resolve(
                msg`Index generation ${{
                  generation: index.generation,
                }} matches the checkout at ${{
                  commit: indexedAt,
                }}.`,
              ),
      };
    case "partial":
      return {
        label: resolve(msg("Partial")),
        tone: "warn",
        detail: resolve(
          msg("Some files are not indexed or references are unresolved. Results may be missing."),
        ),
      };
    case "stale": {
      const moved =
        indexedAt !== null && index.headCommit !== null && index.headCommit !== index.indexedCommit;
      return {
        label: moved
          ? resolve(
              msg`Stale @${{
                commit: indexedAt,
              }}`,
            )
          : resolve(msg("Stale")),
        tone: "warn",
        detail: resolve(
          msg`${plural(
            {
              count: index.changedFiles,
            },
            {
              one: part`${{
                count: index.changedFiles,
              }} file has changed since indexing.`,
              other: part`${{
                count: index.changedFiles,
              }} files have changed since indexing.`,
            },
          )} The next code query refreshes the index.`,
        ),
      };
    }
    case "indexing":
      return {
        label: resolve(msg("Indexing")),
        tone: "muted",
        detail: resolve(msg("Another code query is indexing this checkout.")),
      };
    case "unindexed":
      return {
        label: resolve(msg("Not indexed")),
        tone: "muted",
        detail: resolve(
          msg("This checkout has not been indexed yet. The first code query indexes it."),
        ),
      };
  }
}

export type CodeIndexTarget = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
};

export type CodeIndexRoute = CodeIndexTarget & { readonly symbol?: ProjectCodeSymbol };

export function supportsCodeIndex(config: ServerConfig | null | undefined) {
  const capabilities = config?.environment.capabilities;
  return capabilities?.projectCode === true && capabilities.projectCodeFreshness === true;
}

type CodeIndexMode = "search" | "symbols";
export type CodeIndexDirection = "callers" | "callees";

export const codeIndexLabels = {
  title: msg("Code index"),
  search: msg("Search symbols"),
  submit: msg("Search"),
  refresh: msg("Refresh"),
  loading: msg("Loading…"),
  limited: msg("Only the first matches are shown. Try a narrower search."),
  missing: msg("This symbol is no longer in the index. Refresh after saving the file."),
  ambiguous: msg("Several declarations match this symbol. Check the source."),
  symbols: msg("File path"),
  nodes: msg("Symbols"),
  edges: msg("Code relationships"),
  files: msg("Files"),
  callers: msg("Callers"),
  callees: msg("Callees"),
  open: msg("Open source"),
  empty: msg("No matching symbols."),
  reading: msg("Still reading this checkout. More matches may appear."),
  noCalls: msg("No calls found in the indexed code."),
  hint: msg("Find a symbol or enter a file path to explore callers and callees."),
  unavailable: msg("Code search is not available on this server."),
};

export function codeIndexSearch(mode: CodeIndexMode = "search", text = "", submit = false) {
  const lookup = codeIndexLookup(mode, text);
  return { mode, text, lookup, submitted: submit ? lookup : null };
}

function codeIndexLookup(mode: CodeIndexMode, value: string): ProjectCodeQuery | null {
  const text = value.trim();
  if (!text || text.length > 2048) return null;
  return mode === "search"
    ? { operation: "search", text, limit: 20 }
    : { operation: "symbols", filePath: text, limit: 20 };
}

export function codeIndexRequest(
  { environmentId, projectId, threadId }: CodeIndexTarget,
  query: ProjectCodeQuery,
) {
  return { environmentId, input: { projectId, threadId, query } };
}

export function codeIndexSummary(data: ProjectCodeQueryResult, resolve: M) {
  const { coverage, stats, index } = data;
  const badge = projectCodeIndexBadge(index, resolve);
  const metrics = [
    {
      label: resolve(codeIndexLabels.files),
      value: `${coverage.filesIndexed.toLocaleString()} / ${coverage.filesListed.toLocaleString()}`,
    },
    ...(stats && index?.state !== "unindexed"
      ? [
          { label: resolve(codeIndexLabels.nodes), value: stats.nodes.toLocaleString() },
          { label: resolve(codeIndexLabels.edges), value: stats.edges.toLocaleString() },
        ]
      : []),
  ];
  return {
    badge,
    metrics,
    languages: coverage.indexedLanguages?.join(", "),
    commit: index?.indexedCommit?.slice(0, 7),
    changedPaths: index?.changedPaths.slice(0, 5) ?? [],
  };
}

export function codeIndexResults(data: ProjectCodeQueryResult, resolve: M) {
  const symbols = codeIndexSymbols(data);
  let note: string | undefined;
  if (data.selection.state === "ambiguous") note = resolve(codeIndexLabels.ambiguous);
  else if (data.selection.state === "not-found") note = resolve(codeIndexLabels.missing);
  else if (data.index?.state === "indexing") note = resolve(codeIndexLabels.reading);
  else if (data.coverage.resultLimitReached) note = resolve(codeIndexLabels.limited);
  else if (!symbols.length)
    note = resolve(
      data.operation === "callers" || data.operation === "callees"
        ? codeIndexLabels.noCalls
        : codeIndexLabels.empty,
    );
  return { symbols, note };
}

/** The text and rows both mobile clients show for a query and the checkout's freshness. */
export function codeIndexView(
  result: AsyncResult.AsyncResult<ProjectCodeQueryResult, unknown>,
  status: AsyncResult.AsyncResult<ProjectCodeQueryResult, unknown>,
  resolve: M,
  formatError: (cause: Cause.Cause<unknown>, resolve: M) => string,
) {
  const results = AsyncResult.isSuccess(result) ? codeIndexResults(result.value, resolve) : null;
  const summary = AsyncResult.isSuccess(status) ? codeIndexSummary(status.value, resolve) : null;
  const problem = AsyncResult.isFailure(result) ? formatError(result.cause, resolve) : undefined;
  return {
    results: { symbols: results?.symbols ?? [], note: results?.note ?? "", problem },
    index: {
      title: summary?.badge.label ?? resolve(codeIndexLabels.title),
      metrics: summary?.metrics ?? [],
      changedPaths: summary?.changedPaths ?? [],
      footer: summary
        ? [summary.commit, summary.languages, summary.badge.detail].filter(Boolean).join(" · ")
        : "",
      // Both reads usually fail for the same reason, so only the query's problem is shown.
      problem:
        !problem && AsyncResult.isFailure(status) ? formatError(status.cause, resolve) : undefined,
    },
  };
}

function codeIndexSymbols(data: ProjectCodeQueryResult) {
  if (data.operation === "search") return data.matches.map(({ symbol }) => symbol);
  if (data.operation === "symbols") return data.nodes;
  // A call query also returns the selected declaration. Only show direct neighbours.
  const focus = data.selection.candidates[0];
  if (data.selection.state !== "matched" || !focus) return [];
  const ids = new Set<string>();
  for (const { source, target } of data.edges) {
    if (data.operation === "callers" && target === focus.id) ids.add(source);
    if (data.operation === "callees" && source === focus.id) ids.add(target);
  }
  return data.nodes.filter((node) => ids.has(node.id));
}

export function codeSymbolSelector(symbol: ProjectCodeSymbol) {
  return { name: symbol.name, filePath: symbol.path, line: symbol.startLine };
}

export function codeIndexControls(resolve: M) {
  return {
    modes: [
      { value: "search", label: resolve(codeIndexLabels.nodes) },
      { value: "symbols", label: resolve(codeIndexLabels.symbols) },
    ],
    directions: [
      { value: "callers", label: resolve(codeIndexLabels.callers) },
      { value: "callees", label: resolve(codeIndexLabels.callees) },
    ],
  } as const;
}

export function codeIndexRelations(
  symbol: ProjectCodeSymbol,
  direction: CodeIndexDirection,
): ProjectCodeQuery {
  return { operation: direction, symbol: codeSymbolSelector(symbol), depth: 1, limit: 20 };
}

import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, RunId, ThreadId, TurnItemId } from "./baseSchemas.ts";

/** How many rows an operation may return. */
export const ProjectCodeQueryLimit = Schema.optional(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
);
const depth = Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })));
const pathDepth = Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonEmptyText = Schema.String.check(Schema.isNonEmpty());
const BoundedPath = Schema.String.check(Schema.isMaxLength(2048));
const BoundedIdentifier = Schema.String.check(Schema.isMaxLength(2048));
const BoundedName = Schema.String.check(Schema.isMaxLength(512));
const BoundedText = Schema.String.check(Schema.isMaxLength(2048));

export const ProjectCodeSymbolSelector = Schema.Struct({
  name: NonEmptyText.check(Schema.isMaxLength(512)),
  filePath: Schema.optional(BoundedPath),
  line: Schema.optional(PositiveInt),
});
export type ProjectCodeSymbolSelector = typeof ProjectCodeSymbolSelector.Type;

export const ProjectCodeQuery = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("search"),
    text: NonEmptyText.check(Schema.isMaxLength(2048)),
    limit: ProjectCodeQueryLimit,
  }),
  Schema.Struct({
    operation: Schema.Literal("dead-code"),
    filePath: NonEmptyText.check(Schema.isMaxLength(2048)),
    limit: ProjectCodeQueryLimit,
  }),
  // Without a name, lists the declarations in `filePath`.
  Schema.Struct({
    operation: Schema.Literal("symbols"),
    name: Schema.optional(NonEmptyText.check(Schema.isMaxLength(512))),
    filePath: Schema.optional(BoundedPath),
    limit: ProjectCodeQueryLimit,
  }).check(
    Schema.makeFilter(
      (query) =>
        query.name !== undefined ||
        query.filePath !== undefined ||
        "A symbols query needs a name or a filePath.",
    ),
  ),
  Schema.Struct({
    operation: Schema.Literal("callers"),
    symbol: ProjectCodeSymbolSelector,
    depth,
    limit: ProjectCodeQueryLimit,
  }),
  Schema.Struct({
    operation: Schema.Literal("callees"),
    symbol: ProjectCodeSymbolSelector,
    depth,
    limit: ProjectCodeQueryLimit,
  }),
  Schema.Struct({
    operation: Schema.Literal("references"),
    symbol: ProjectCodeSymbolSelector,
    limit: ProjectCodeQueryLimit,
  }),
  Schema.Struct({
    operation: Schema.Literal("dependencies"),
    filePath: NonEmptyText.check(Schema.isMaxLength(2048)),
    direction: Schema.Literals(["imports", "imported-by"]),
    limit: ProjectCodeQueryLimit,
  }),
  Schema.Struct({
    operation: Schema.Literal("impact"),
    symbol: ProjectCodeSymbolSelector,
    depth,
    limit: ProjectCodeQueryLimit,
  }),
  // Callers walked toward test files; a static reachability candidate, not coverage.
  Schema.Struct({
    operation: Schema.Literal("tests"),
    symbol: ProjectCodeSymbolSelector,
    depth,
    limit: ProjectCodeQueryLimit,
  }),
  // Declarations in `filePath` overlapping `lineRanges` (all of them when omitted), each with
  // its callers and the tests that reach it. One request so a review costs one index pass.
  Schema.Struct({
    operation: Schema.Literal("affected"),
    filePath: NonEmptyText.check(Schema.isMaxLength(2048)),
    lineRanges: Schema.optional(
      Schema.Array(Schema.Struct({ start: PositiveInt, end: PositiveInt })).check(
        Schema.isMaxLength(200),
      ),
    ),
    limit: ProjectCodeQueryLimit,
  }),
  // Whether `from` reaches `to` along outgoing call edges, breadth first, within `depth` hops
  // and a fixed visit budget. Not finding a path is bounded, never proof there is none.
  Schema.Struct({
    operation: Schema.Literal("path"),
    from: ProjectCodeSymbolSelector,
    to: ProjectCodeSymbolSelector,
    depth: pathDepth,
  }),
  Schema.Struct({ operation: Schema.Literal("status") }),
  // Compares the existing index to the checkout without indexing anything.
  Schema.Struct({ operation: Schema.Literal("freshness") }),
]);
export type ProjectCodeQuery = typeof ProjectCodeQuery.Type;

export const ProjectCodeQueryInput = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optional(ThreadId),
  query: ProjectCodeQuery,
});
export type ProjectCodeQueryInput = typeof ProjectCodeQueryInput.Type;

/** Why no plugin answered a code query. `not-installed` also covers a server with none selected. */
export const ProjectCodePluginFailure = Schema.Literals([
  "timed-out",
  "too-large",
  "not-installed",
  "not-running",
  "no-code-query",
  "thread-unavailable",
  "plugin-error",
]);
export type ProjectCodePluginFailure = typeof ProjectCodePluginFailure.Type;

// A draft reads this detail directly from the project worker. Thread operations
// carry the same fields in their declared plugin error.
export const ProjectCodeFailureDetail = Schema.Struct({
  cause: Schema.Literals([
    "timeout",
    "stale",
    "missing",
    "invalid-input",
    "unreadable",
    "limit",
    "internal",
  ]),
  retryable: Schema.Boolean,
});
export type ProjectCodeFailureDetail = typeof ProjectCodeFailureDetail.Type;

export const ProjectCodeError = Schema.Union([
  Schema.TaggedStruct("project-not-found", { projectId: ProjectId }),
  Schema.TaggedStruct("thread-project-mismatch", { projectId: ProjectId, threadId: ThreadId }),
  Schema.TaggedStruct("authority-failed", {
    authority: Schema.Literals([
      "project-store",
      "thread-store",
      "workspace-paths",
      "workspace-entries",
    ]),
  }),
  Schema.TaggedStruct("path-outside-checkout", { path: BoundedPath }),
  Schema.TaggedStruct("analysis-failed", {
    path: BoundedPath,
    reason: Schema.Literals(["worker-failed", "invalid-result"]),
    // Beside `reason`, not in it: older clients reject reasons they do not know.
    settingsProblem: Schema.optionalKey(Schema.String),
    plugin: Schema.optionalKey(
      Schema.Struct({
        id: Schema.String,
        failure: ProjectCodePluginFailure,
        detail: Schema.optionalKey(ProjectCodeFailureDetail),
      }),
    ),
  }),
]);
export type ProjectCodeError = typeof ProjectCodeError.Type;

export const ProjectCodeSymbol = Schema.Struct({
  id: BoundedIdentifier,
  name: BoundedName,
  qualifiedName: BoundedText,
  kind: BoundedName,
  language: BoundedName,
  path: BoundedPath,
  startLine: PositiveInt,
  endLine: PositiveInt,
  startColumn: NonNegativeInt,
  endColumn: NonNegativeInt,
  signature: Schema.NullOr(BoundedText),
  isExported: Schema.Boolean,
});
export type ProjectCodeSymbol = typeof ProjectCodeSymbol.Type;

export const ProjectCodeEdge = Schema.Struct({
  source: BoundedIdentifier,
  target: BoundedIdentifier,
  kind: BoundedName,
  confidence: Schema.NullOr(Schema.Number),
  resolvedBy: Schema.NullOr(BoundedName),
  provenance: Schema.NullOr(Schema.Literals(["tree-sitter", "scip", "heuristic"])),
  evidenceGrade: Schema.Literals(["compiler-indexed", "static-candidate", "heuristic-candidate"]),
  line: Schema.NullOr(PositiveInt),
  column: Schema.NullOr(NonNegativeInt),
  referenceName: Schema.NullOr(BoundedName),
  candidateTargets: Schema.Array(BoundedIdentifier).check(Schema.isMaxLength(20)),
});
export type ProjectCodeEdge = typeof ProjectCodeEdge.Type;

export const ProjectCodeMatch = Schema.Struct({
  symbol: ProjectCodeSymbol,
  score: Schema.Number,
  highlights: Schema.Array(BoundedText).check(Schema.isMaxLength(16)),
});
export type ProjectCodeMatch = typeof ProjectCodeMatch.Type;

export const ProjectCodeUnresolvedReference = Schema.Struct({
  from: BoundedIdentifier,
  name: BoundedName,
  kind: BoundedName,
  filePath: BoundedPath,
  language: Schema.NullOr(BoundedName),
  line: PositiveInt,
  column: NonNegativeInt,
  candidates: Schema.Array(BoundedIdentifier).check(Schema.isMaxLength(20)),
});
export type ProjectCodeUnresolvedReference = typeof ProjectCodeUnresolvedReference.Type;

export const ProjectCodeFile = Schema.Struct({ path: BoundedPath });
export type ProjectCodeFile = typeof ProjectCodeFile.Type;

export const ProjectCodeSourceDigest = Schema.Struct({
  path: BoundedPath,
  digest: Schema.String.check(Schema.isMaxLength(64)),
  verified: Schema.Boolean,
});
export type ProjectCodeSourceDigest = typeof ProjectCodeSourceDigest.Type;

export const ProjectCodeSelection = Schema.Struct({
  state: Schema.Literals(["not-required", "matched", "ambiguous", "not-found"]),
  candidates: Schema.Array(ProjectCodeSymbol).check(Schema.isMaxLength(200)),
});
export type ProjectCodeSelection = typeof ProjectCodeSelection.Type;

export const ProjectCodeCoverage = Schema.Struct({
  state: Schema.Literals(["complete", "partial", "stale", "unavailable"]),
  catalogRevision: Schema.String,
  relationSemantics: Schema.Literal("static-candidates"),
  columnEncoding: Schema.Literal("utf16-code-units"),
  // The analyzer's supported-language catalog, not what this checkout contains.
  languages: Schema.Array(BoundedName).check(Schema.isMaxLength(64)),
  // Languages of files actually indexed in this checkout. Older servers omit it.
  indexedLanguages: Schema.optionalKey(Schema.Array(BoundedName).check(Schema.isMaxLength(64))),
  filesListed: NonNegativeInt,
  filesIndexed: NonNegativeInt,
  filesSkipped: NonNegativeInt,
  filesUnsupported: NonNegativeInt,
  filesFailed: NonNegativeInt,
  pendingReferences: NonNegativeInt,
  resultLimitReached: Schema.Boolean,
  limitations: Schema.Array(BoundedText).check(Schema.isMaxLength(16)),
});
export type ProjectCodeCoverage = typeof ProjectCodeCoverage.Type;

export const ProjectCodeStats = Schema.Struct({
  nodes: NonNegativeInt,
  edges: NonNegativeInt,
  files: NonNegativeInt,
  lastUpdated: Schema.Number,
});
export type ProjectCodeStats = typeof ProjectCodeStats.Type;

export const ProjectCodeIndexInfo = Schema.Struct({
  state: Schema.Literals(["ready", "partial", "stale", "unindexed", "indexing"]),
  indexedCommit: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  headCommit: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  // Increments each time a build publishes a changed index.
  generation: NonNegativeInt,
  indexedAt: Schema.NullOr(Schema.Number),
  changedFiles: NonNegativeInt,
  changedPaths: Schema.Array(BoundedPath).check(Schema.isMaxLength(20)),
});
export type ProjectCodeIndexInfo = typeof ProjectCodeIndexInfo.Type;

export const ProjectCodeSymbolGroup = Schema.Struct({
  symbol: BoundedIdentifier,
  callers: Schema.Array(BoundedIdentifier).check(Schema.isMaxLength(200)),
  tests: Schema.Array(BoundedIdentifier).check(Schema.isMaxLength(200)),
});
export type ProjectCodeSymbolGroup = typeof ProjectCodeSymbolGroup.Type;

export const ProjectCodePathSearch = Schema.Struct({
  found: Schema.Boolean,
  maxDepth: PositiveInt,
  visitedSymbols: NonNegativeInt,
  // The walk hit its visit budget before exhausting `maxDepth`.
  walkTruncated: Schema.Boolean,
  // Which endpoint `selection` describes when it is not matched.
  unresolvedEndpoint: Schema.NullOr(Schema.Literals(["from", "to"])),
});
export type ProjectCodePathSearch = typeof ProjectCodePathSearch.Type;

export const ProjectCodeQueryResult = Schema.Struct({
  operation: Schema.Literals([
    "search",
    "symbols",
    "callers",
    "callees",
    "references",
    "dependencies",
    "impact",
    "status",
    "tests",
    "affected",
    "dead-code",
    "freshness",
    "path",
  ]),
  checkoutPath: Schema.String.check(Schema.isMaxLength(4096)),
  matches: Schema.Array(ProjectCodeMatch).check(Schema.isMaxLength(200)),
  nodes: Schema.Array(ProjectCodeSymbol).check(Schema.isMaxLength(200)),
  edges: Schema.Array(ProjectCodeEdge).check(Schema.isMaxLength(200)),
  files: Schema.Array(ProjectCodeFile).check(Schema.isMaxLength(200)),
  unresolvedReferences: Schema.Array(ProjectCodeUnresolvedReference).check(Schema.isMaxLength(200)),
  selection: ProjectCodeSelection,
  sourceDigests: Schema.Array(ProjectCodeSourceDigest).check(Schema.isMaxLength(200)),
  stats: Schema.NullOr(ProjectCodeStats),
  coverage: ProjectCodeCoverage,
  // Optional so clients keep decoding servers from before index tracking.
  index: Schema.optionalKey(ProjectCodeIndexInfo),
  symbolGroups: Schema.optionalKey(
    Schema.Array(ProjectCodeSymbolGroup).check(Schema.isMaxLength(20)),
  ),
  // For `path`, `nodes` and `edges` are the route in order, `from` first.
  pathSearch: Schema.optionalKey(ProjectCodePathSearch),
});
export type ProjectCodeQueryResult = typeof ProjectCodeQueryResult.Type;

/** Observations in the linked thread. These are independent of forge diffs and checks. */
export const LinkedWorkObservation = Schema.Struct({
  itemId: TurnItemId,
  runId: Schema.NullOr(RunId),
  path: NonEmptyText.check(
    Schema.isMaxLength(512),
    Schema.isPattern(/^(?!\/|[a-zA-Z]:|(?:.*\/)?\.\.(?:\/|$))[^\\\p{Cc}]+$/u),
  ),
});
export const LinkedWorkEvidence = Schema.Struct({
  pluginId: BoundedName,
  threadId: ThreadId,
  recordedChanges: Schema.Array(LinkedWorkObservation).check(Schema.isBetweenLength(1, 5)),
});

/** File edits from one checkout, kept separate from project-wide checkpoint observations. */
const FileLineage = Schema.Struct({
  pluginId: BoundedName,
  threadId: ThreadId,
  revision: BoundedName,
  coverage: Schema.Literals(["complete", "partial", "unavailable"]),
  checkout: Schema.Literals(["verified", "missing", "unavailable"]),
  truncated: Schema.Boolean,
  sourceDigest: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  edits: Schema.Array(
    Schema.Struct({
      itemId: TurnItemId,
      runId: Schema.NullOr(RunId),
      action: Schema.Literals(["add", "update", "delete", "rename", "unknown"]),
      matchedSymbols: Schema.Array(BoundedIdentifier).check(Schema.isMaxLength(8)),
    }),
  ).check(Schema.isMaxLength(10)),
  gaps: Schema.Array(BoundedName).check(Schema.isMaxLength(32)),
});
export const ProjectFileHistoryInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  repositoryId: Schema.optional(NonEmptyText.check(Schema.isMaxLength(256))),
  projectId: ProjectId,
  path: NonEmptyText.check(Schema.isMaxLength(2048)),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type ProjectFileHistoryInput = typeof ProjectFileHistoryInput.Type;

export const ProjectFileHistoryEntry = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String.check(Schema.isMaxLength(512)),
  archived: Schema.Boolean,
  checkpoints: PositiveInt,
  lastCheckpointAt: IsoDateTime,
  lastKind: BoundedName,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type ProjectFileHistoryEntry = typeof ProjectFileHistoryEntry.Type;

export const ProjectFileHistoryResult = Schema.Struct({
  lineage: Schema.optionalKey(FileLineage),
  path: BoundedPath,
  // A checkpoint lists files that changed in its workspace since the previous one, whoever
  // changed them; shared workspaces make "authored" a claim this index cannot back.
  relation: Schema.Literal("present-at-checkpoint"),
  entries: Schema.Array(ProjectFileHistoryEntry).check(Schema.isMaxLength(50)),
  limitReached: Schema.Boolean,
  index: Schema.Struct({
    state: Schema.Literals(["complete", "catching-up"]),
    pendingCheckpoints: NonNegativeInt,
  }),
});
export type ProjectFileHistoryResult = typeof ProjectFileHistoryResult.Type;

export const ProjectFileHistoryError = Schema.Union([
  Schema.TaggedStruct("project-not-found", { projectId: ProjectId }),
  Schema.TaggedStruct("history-unavailable", {}),
]);
export type ProjectFileHistoryError = typeof ProjectFileHistoryError.Type;

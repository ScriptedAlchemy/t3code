// Compatibility wire schemas for pre-federation clients. No plugin implementation is imported.
import {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2LinkedSender,
} from "./orchestrationV2.ts";
import * as Schema from "effect/Schema";
import {
  OrchestrationSearchThreadsInput,
  OrchestrationSearchThreadsResult,
} from "./threadSearch.ts";

import {
  CommandId,
  TrimmedNonEmptyString,
  IsoDateTime,
  ProjectId,
  ThreadId,
  MessageId,
  RunId,
} from "./baseSchemas.ts";

const limit = Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })));
const depth = Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })));
const pathDepth = Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonEmptyText = Schema.String.check(Schema.isNonEmpty());
const BoundedPath = Schema.String.check(Schema.isMaxLength(2048));
const BoundedIdentifier = Schema.String.check(Schema.isMaxLength(2048));
const BoundedName = Schema.String.check(Schema.isMaxLength(512));
const BoundedText = Schema.String.check(Schema.isMaxLength(2048));

const ProjectCodeSymbolSelector = Schema.Struct({
  name: NonEmptyText.check(Schema.isMaxLength(512)),
  filePath: Schema.optional(BoundedPath),
  line: Schema.optional(PositiveInt),
});

const ProjectCodeQuery = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("search"),
    text: NonEmptyText.check(Schema.isMaxLength(2048)),
    limit,
  }),
  // Without a name, lists the declarations in `filePath`.
  Schema.Struct({
    operation: Schema.Literal("symbols"),
    name: Schema.optional(NonEmptyText.check(Schema.isMaxLength(512))),
    filePath: Schema.optional(BoundedPath),
    limit,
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
    limit,
  }),
  Schema.Struct({
    operation: Schema.Literal("callees"),
    symbol: ProjectCodeSymbolSelector,
    depth,
    limit,
  }),
  Schema.Struct({
    operation: Schema.Literal("references"),
    symbol: ProjectCodeSymbolSelector,
    limit,
  }),
  Schema.Struct({
    operation: Schema.Literal("dependencies"),
    filePath: NonEmptyText.check(Schema.isMaxLength(2048)),
    direction: Schema.Literals(["imports", "imported-by"]),
    limit,
  }),
  Schema.Struct({
    operation: Schema.Literal("impact"),
    symbol: ProjectCodeSymbolSelector,
    depth,
    limit,
  }),
  // Callers walked toward test files; a static reachability candidate, not coverage.
  Schema.Struct({
    operation: Schema.Literal("tests"),
    symbol: ProjectCodeSymbolSelector,
    depth,
    limit,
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
    limit,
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
]).annotate({ parseOptions: { onExcessProperty: "error" } });

export const ProjectCodeQueryInput = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optional(ThreadId),
  query: ProjectCodeQuery,
});
export type ProjectCodeQueryInput = typeof ProjectCodeQueryInput.Type;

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
  }),
]);
export type ProjectCodeError = typeof ProjectCodeError.Type;

const ProjectCodeSymbol = Schema.Struct({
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

const ProjectCodeEdge = Schema.Struct({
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

const ProjectCodeMatch = Schema.Struct({
  symbol: ProjectCodeSymbol,
  score: Schema.Number,
  highlights: Schema.Array(BoundedText).check(Schema.isMaxLength(16)),
});

const ProjectCodeUnresolvedReference = Schema.Struct({
  from: BoundedIdentifier,
  name: BoundedName,
  kind: BoundedName,
  filePath: BoundedPath,
  language: Schema.NullOr(BoundedName),
  line: PositiveInt,
  column: NonNegativeInt,
  candidates: Schema.Array(BoundedIdentifier).check(Schema.isMaxLength(20)),
});

const ProjectCodeFile = Schema.Struct({ path: BoundedPath });

const ProjectCodeSourceDigest = Schema.Struct({
  path: BoundedPath,
  digest: Schema.String.check(Schema.isMaxLength(64)),
  verified: Schema.Boolean,
});

const ProjectCodeSelection = Schema.Struct({
  state: Schema.Literals(["not-required", "matched", "ambiguous", "not-found"]),
  candidates: Schema.Array(ProjectCodeSymbol).check(Schema.isMaxLength(200)),
});

const ProjectCodeCoverage = Schema.Struct({
  state: Schema.Literals(["complete", "partial", "stale", "unavailable"]),
  catalogRevision: Schema.String,
  relationSemantics: Schema.Literal("static-candidates"),
  columnEncoding: Schema.Literal("utf16-code-units"),

  languages: Schema.Array(BoundedName).check(Schema.isMaxLength(64)),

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

const ProjectCodeStats = Schema.Struct({
  nodes: NonNegativeInt,
  edges: NonNegativeInt,
  files: NonNegativeInt,
  lastUpdated: Schema.Number,
});

const ProjectCodeIndexInfo = Schema.Struct({
  state: Schema.Literals(["ready", "partial", "stale", "unindexed", "indexing"]),
  indexedCommit: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  headCommit: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),

  generation: NonNegativeInt,
  indexedAt: Schema.NullOr(Schema.Number),
  changedFiles: NonNegativeInt,
  changedPaths: Schema.Array(BoundedPath).check(Schema.isMaxLength(20)),

  refresh: Schema.optionalKey(Schema.Literals(["building", "failed"])),
});

const ProjectCodeSymbolGroup = Schema.Struct({
  symbol: BoundedIdentifier,
  callers: Schema.Array(BoundedIdentifier).check(Schema.isMaxLength(200)),
  tests: Schema.Array(BoundedIdentifier).check(Schema.isMaxLength(200)),
});

const ProjectCodePathSearch = Schema.Struct({
  found: Schema.Boolean,
  maxDepth: PositiveInt,
  visitedSymbols: NonNegativeInt,
  // The walk hit its visit budget before exhausting `maxDepth`.
  walkTruncated: Schema.Boolean,
  // Which endpoint `selection` describes when it is not matched.
  unresolvedEndpoint: Schema.NullOr(Schema.Literals(["from", "to"])),
});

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
  sourceDigests: Schema.Array(ProjectCodeSourceDigest).check(Schema.isMaxLength(50)),
  stats: Schema.NullOr(ProjectCodeStats),
  coverage: ProjectCodeCoverage,

  index: Schema.optionalKey(ProjectCodeIndexInfo),
  symbolGroups: Schema.optionalKey(
    Schema.Array(ProjectCodeSymbolGroup).check(Schema.isMaxLength(20)),
  ),
  // For `path`, `nodes` and `edges` are the route in order, `from` first.
  pathSearch: Schema.optionalKey(ProjectCodePathSearch),
});
export type ProjectCodeQueryResult = typeof ProjectCodeQueryResult.Type;

export const ProjectFileHistoryInput = Schema.Struct({
  projectId: ProjectId,
  path: NonEmptyText.check(Schema.isMaxLength(2048)),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type ProjectFileHistoryInput = typeof ProjectFileHistoryInput.Type;

const ProjectFileHistoryEntry = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String.check(Schema.isMaxLength(512)),
  archived: Schema.Boolean,
  checkpoints: PositiveInt,
  lastCheckpointAt: IsoDateTime,
  lastKind: BoundedName,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});

export const ProjectFileHistoryResult = Schema.Struct({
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

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const ProjectKnowledgeReadSourceInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  messageId: MessageId,
  digest: Schema.optionalKey(digest),
  includeArchived: Schema.optionalKey(Schema.Boolean),
});
export type ProjectKnowledgeReadSourceInput = typeof ProjectKnowledgeReadSourceInput.Type;
export const ProjectKnowledgeSource = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("available"),
    source: Schema.Struct({
      kind: Schema.Literal("message"),
      threadId: ThreadId,
      messageId: MessageId,
      digest,
      runId: Schema.optionalKey(RunId),
    }),
    text: Schema.String,
    title: Schema.String,
    role: Schema.Literals(["user", "assistant"]),
    provenance: Schema.optionalKey(
      Schema.Struct({
        createdBy: OrchestrationV2Actor,
        creationSource: OrchestrationV2CreationSource,
        senderThreadId: Schema.optional(ThreadId),
        linkedSender: Schema.optional(OrchestrationV2LinkedSender),
      }),
    ),
    createdAt: IsoDateTime,
    archived: Schema.Boolean,
  }),
  Schema.Struct({
    state: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "missing",
      "deleted",
      "archived",
      "wrong_project",
      "streaming",
      "changed",
    ]),
  }),
]);
export type ProjectKnowledgeSource = typeof ProjectKnowledgeSource.Type;

export const ProjectKnowledgeSearchInput = Schema.Struct({
  query: OrchestrationSearchThreadsInput.fields.query.check(Schema.isPattern(/^[^\u0000]*$/u)),
  projectId: ProjectId,
  requestId: CommandId,
  limit: OrchestrationSearchThreadsInput.fields.limit,
  messageLimit: OrchestrationSearchThreadsInput.fields.limit,
  includeArchived: Schema.optionalKey(Schema.Literal(false)),
  minTrust: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  entities: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).check(
      Schema.isMaxLength(32),
    ),
  ),
  entityMatch: Schema.optionalKey(Schema.Literals(["any", "all"])),
  includeSuperseded: Schema.optionalKey(Schema.Boolean),
  includeSetAside: Schema.optionalKey(Schema.Boolean),
  recordRetrieval: Schema.optionalKey(Schema.Boolean),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ProjectKnowledgeSearchInput = typeof ProjectKnowledgeSearchInput.Type;
export const ProjectKnowledgeSearchResult = Schema.Struct({
  messages: OrchestrationSearchThreadsResult,
  facts: Schema.Struct({
    state: Schema.Literal("unavailable"),
    reason: Schema.Literal("kernel_unavailable"),
  }),
});

export class ProjectKnowledgeError extends Schema.TaggedError<ProjectKnowledgeError>()(
  "ProjectKnowledgeError",
  {
    reason: Schema.Literals(["storage", "missing_project"]),
    projectId: ProjectId,
  },
) {}

import { PluginOperationScope, RunId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const identifier = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512));
const revision = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128));
const limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }));

export const FeatureEvidenceDeclaration = Schema.Struct({ version: Schema.Literal("1") });

export class FeatureEvidenceError extends Schema.TaggedError<
  FeatureEvidenceError,
  { readonly brand: unique symbol }
>()("FeatureEvidenceError", {
  reason: Schema.Literals([
    "undeclared",
    "unavailable",
    "invalid-scope",
    "invalid-input",
    "not-found",
    "stale",
    "internal",
  ]),
}) {}

export const FeatureEvidenceKind = Schema.Literals(["message", "run", "turn-item"]);
export type FeatureEvidenceKind = typeof FeatureEvidenceKind.Type;

export const FeatureEvidenceQuery = Schema.Struct({
  kind: FeatureEvidenceKind,
  runId: Schema.optionalKey(RunId),
  revision: Schema.optionalKey(revision),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_096))),
  limit,
});
export type FeatureEvidenceQuery = typeof FeatureEvidenceQuery.Type;

export const FeatureEvidencePage = Schema.Struct({
  revision,
  watermark: position,
  items: Schema.Array(
    Schema.Struct({ id: identifier, runId: Schema.NullOr(RunId), characters: position }),
  ).check(Schema.isMaxLength(100)),
  nextCursor: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4_096))),
  completeness: Schema.Literals(["complete", "more"]),
});
export type FeatureEvidencePage = typeof FeatureEvidencePage.Type;

export const FeatureEvidenceRecordQuery = Schema.Struct({
  kind: FeatureEvidenceKind,
  id: identifier,
  revision,
  offset: position,
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_192 })),
});
export type FeatureEvidenceRecordQuery = typeof FeatureEvidenceRecordQuery.Type;

export const FeatureEvidenceRecord = Schema.Struct({
  revision,
  encoding: Schema.Literal("orchestration-v2-json"),
  json: Schema.String.check(Schema.isMaxLength(16_384)),
  characters: position,
  nextOffset: Schema.NullOr(position),
  completeness: Schema.Literals(["complete", "more"]),
});
export type FeatureEvidenceRecord = typeof FeatureEvidenceRecord.Type;

export const FeatureEvidenceWorkspace = Schema.Struct({
  scope: PluginOperationScope,
  revision,
  watermark: position,
  projectTitle: Schema.String.check(Schema.isMaxLength(2_048)),
  threadTitle: Schema.String.check(Schema.isMaxLength(2_048)),
  workspaceRoot: Schema.String.check(Schema.isMaxLength(8_192)),
  cwd: Schema.String.check(Schema.isMaxLength(8_192)),
  worktreePath: Schema.NullOr(Schema.String.check(Schema.isMaxLength(8_192))),
  branch: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024))),
  projectDeleted: Schema.Boolean,
  threadDeleted: Schema.Boolean,
  projectArchived: Schema.Boolean,
  threadArchived: Schema.Boolean,
});
export type FeatureEvidenceWorkspace = typeof FeatureEvidenceWorkspace.Type;

export const FeatureEvidenceChangesQuery = Schema.Struct({
  afterSequence: position,
  throughSequence: Schema.optionalKey(position),
  limit,
});
export type FeatureEvidenceChangesQuery = typeof FeatureEvidenceChangesQuery.Type;

export const FeatureEvidenceChanges = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      sequence: position,
      subject: Schema.Literals(["thread", "project"]),
      eventType: Schema.String.check(Schema.isMaxLength(128)),
      entityId: Schema.NullOr(identifier),
    }),
  ).check(Schema.isMaxLength(100)),
  nextSequence: position,
  throughSequence: position,
  prunedThroughSequence: position,
  completeness: Schema.Literals(["complete", "more", "resync-required"]),
});
export type FeatureEvidenceChanges = typeof FeatureEvidenceChanges.Type;

/** Bound to an admitted invocation's environment, project and thread; no caller-selected scope. */
export class FeatureEvidence extends Context.Service<
  FeatureEvidence,
  {
    /** Revision covers persisted project/thread state, not uncommitted filesystem contents. */
    readonly readWorkspace: Effect.Effect<FeatureEvidenceWorkspace, FeatureEvidenceError>;
    /** Canonical records owned by this thread, ordered by id; inherited fork history is excluded. */
    readonly query: (
      query: FeatureEvidenceQuery,
    ) => Effect.Effect<FeatureEvidencePage, FeatureEvidenceError>;
    /**
     * Concatenate slices before decoding the public OrchestrationV2…Json schema for the kind.
     * Offsets count Unicode code points; follow nextOffset rather than JavaScript string.length.
     * A changed revision fails stale instead of combining content from two versions.
     */
    readonly readRecord: (
      query: FeatureEvidenceRecordQuery,
    ) => Effect.Effect<FeatureEvidenceRecord, FeatureEvidenceError>;
    /**
     * Durable metadata catch-up through a fixed watermark, including deletion/workspace changes.
     * Resync-required invalidates the old cursor: rebuild from current evidence before advancing.
     */
    readonly readChanges: (
      query: FeatureEvidenceChangesQuery,
    ) => Effect.Effect<FeatureEvidenceChanges, FeatureEvidenceError>;
  }
>()("@t3tools/plugin-api/featureEvidence") {}

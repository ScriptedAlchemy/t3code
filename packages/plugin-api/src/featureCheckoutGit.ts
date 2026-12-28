import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

const Token = Schema.String.check(Schema.isMaxLength(96));
const ObjectId = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
const Path = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));

/** An advertised query-v2 host read: `{ id, read: { checkoutGit: query } }`. */
export const FeatureCheckoutGitQuery = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("snapshot"),
    cursor: Schema.optionalKey(Token),
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("compare"),
    revision: Token,
    path: Path,
    base: ObjectId,
    tip: ObjectId,
  }),
]);
export type FeatureCheckoutGitQuery = typeof FeatureCheckoutGitQuery.Type;

const Ref = Schema.Struct({ ref: Schema.String, oid: ObjectId });
const GitEntry = Schema.Struct({
  path: Path,
  blob: ObjectId,
  mode: Schema.String,
});
const IndexEntry = Schema.Struct({
  ...GitEntry.fields,
  stage: Schema.Literals([0, 1, 2, 3]),
});

export const FeatureCheckoutGitReply = Schema.Union([
  Schema.Struct({
    state: Schema.Literals(["unavailable", "stale", "invalid-input"]),
  }),
  Schema.Struct({
    state: Schema.Literal("ready"),
    kind: Schema.Literal("snapshot"),
    revision: Token,
    /** Fully qualified ref or null for detached HEAD. The object is null on an unborn branch. */
    head: Schema.Struct({ ref: Schema.NullOr(Schema.String), oid: Schema.NullOr(ObjectId) }),
    defaultRef: Schema.NullOr(
      Schema.Struct({
        ...Ref.fields,
        source: Schema.Literals(["remote-head", "remote-branch", "local-branch"]),
      }),
    ),
    shallow: Schema.Boolean,
    /** Counts against the upstream, or the default if there is no upstream. */
    divergence: Schema.NullOr(
      Schema.Struct({
        ref: Schema.String,
        ahead: Schema.Int,
        behind: Schema.Int,
      }),
    ),
    /** Only the association admitted for this invocation. No filesystem paths are included. */
    association: Schema.Struct({
      threadId: Schema.optionalKey(ThreadId),
      repositoryId: Schema.optionalKey(Schema.String),
      worktreeId: Schema.optionalKey(Schema.String),
    }),
    refs: Schema.Array(Schema.Struct({ ...Ref.fields, at: Schema.NullOr(Schema.Int) })),
    changes: Schema.Array(
      Schema.Struct({
        path: Path,
        previousPath: Schema.NullOr(Path),
        index: Schema.String,
        working: Schema.String,
      }),
    ),
    /** Missing rows or incomplete Git evidence. Null divergence never represents zero. */
    partial: Schema.Boolean,
    /** A cursor and its revision are valid only while this invocation is pending. */
    cursor: Schema.optionalKey(Token),
  }),
  Schema.Struct({
    state: Schema.Literal("ready"),
    kind: Schema.Literal("compare"),
    base: ObjectId,
    tip: ObjectId,
    mergeBase: Schema.NullOr(ObjectId),
    /** Path at the merge base, using the old path if Git found a rename into this path. */
    before: Schema.NullOr(GitEntry),
    after: Schema.NullOr(GitEntry),
    directBase: Schema.NullOr(GitEntry),
    index: Schema.Array(IndexEntry),
    rename: Schema.NullOr(Schema.Struct({ from: Path, to: Path, similarity: Schema.Int })),
    partial: Schema.Boolean,
  }),
]);
export type FeatureCheckoutGitReply = typeof FeatureCheckoutGitReply.Type;

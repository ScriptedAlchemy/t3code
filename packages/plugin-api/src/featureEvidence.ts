import {
  IsoDateTime,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2LinkedSender } from "@t3tools/contracts/messageProvenance";
import {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import { LinkedWorkObservation } from "@t3tools/contracts/projectCode";
import { PluginOperationScope } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PullRequestActivity,
  PullRequestChecks,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";
import { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { defineFeatureOperation } from "./feature.ts";

/** Project search can suggest sources. The host checks SHA-256 of JSON.stringify(message.text)
 * and returns the original message with its own attribution. */
export const ThreadSearchEvidence = defineFeatureOperation({
  localId: "thread-search-evidence",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({
    query: Schema.String.check(Schema.isBetweenLength(2, 200)),
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
  }),
  output: Schema.Struct({
    matches: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        messageId: MessageId,
        digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      }),
    ).check(Schema.isMaxLength(5)),
  }),
  error: Schema.Never,
});

/** Optional context for a native history page. Every source must belong to that page and run. */
export const ThreadReadEvidence = defineFeatureOperation({
  localId: "thread-read-evidence",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ runIds: Schema.Array(RunId).check(Schema.isBetweenLength(1, 3)) }),
  output: Schema.Struct({
    summaries: Schema.Array(
      Schema.Struct({
        runId: RunId,
        text: Schema.String.check(Schema.isBetweenLength(1, 360)),
        sources: Schema.Array(
          Schema.Struct({
            messageId: MessageId,
            digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
          }),
        ).check(Schema.isBetweenLength(1, 6)),
      }),
    ).check(Schema.isMaxLength(3)),
  }),
  error: Schema.Never,
});

/** Only for a visible link in the calling thread. T3 supplies review paths from the current page. */
export const LinkedWorkReadEvidence = defineFeatureOperation({
  localId: "linked-work-evidence",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({
    target: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("pull-request"),
        host: Schema.String,
        repository: Schema.String,
        number: Schema.Int,
        headSha: Schema.NullOr(Schema.String),
        checks: Schema.Struct({
          passed: Schema.Int,
          pending: Schema.Int,
          failed: Schema.Int,
          incomplete: Schema.Boolean,
        }),
      }),
      Schema.Struct({
        kind: Schema.Literal("issue"),
        tracker: Schema.String,
        host: Schema.String,
        scope: Schema.String,
        key: Schema.String,
      }),
    ]),
    reviewPaths: Schema.Array(Schema.String.check(Schema.isBetweenLength(1, 512))).check(
      Schema.isMaxLength(20),
    ),
  }),
  output: Schema.Struct({
    recordedChanges: Schema.Array(LinkedWorkObservation).check(Schema.isMaxLength(5)),
  }),
  error: Schema.Never,
});

const lineageId = Schema.String.check(Schema.isBetweenLength(1, 2048));

/** The subset of code-lineage v1 consumed by file history. Extra provider details stay local. */
export const CodeLineageEvidence = defineFeatureOperation({
  localId: "code-lineage",
  version: "1",
  scope: "thread",
  access: "read",
  requiresCheckout: true,
  input: Schema.Struct({ filePath: lineageId, repository: Schema.optionalKey(lineageId) }),
  output: Schema.Struct({
    filePath: lineageId,
    repository: Schema.optionalKey(lineageId),
    revision: Schema.String.check(Schema.isBetweenLength(1, 128)),
    sourceDigest: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
    symbols: Schema.Array(Schema.Struct({ id: lineageId, qualifiedName: lineageId })).check(
      Schema.isMaxLength(64),
    ),
    coverage: Schema.Struct({
      checkout: Schema.Literals(["verified", "missing", "unavailable"]),
      history: Schema.Literals(["complete", "partial", "unavailable"]),
      gaps: Schema.Array(Schema.String.check(Schema.isBetweenLength(1, 128))).check(
        Schema.isMaxLength(32),
      ),
    }),
    edits: Schema.Array(
      Schema.Struct({
        itemId: TurnItemId,
        filePath: lineageId,
        previousPath: Schema.optionalKey(Schema.NullOr(lineageId)),
        owner: Schema.Struct({ threadId: ThreadId }),
        run: Schema.NullOr(Schema.Struct({ id: RunId })),
        action: Schema.Literals(["add", "update", "delete", "rename", "unknown"]),
        hunks: Schema.Array(
          Schema.Struct({
            state: Schema.Literals([
              "matched",
              "historical",
              "ambiguous",
              "deleted",
              "renamed",
              "unknown",
            ]),
            symbolChanges: Schema.Array(
              Schema.Struct({ symbolIds: Schema.Array(lineageId).check(Schema.isMaxLength(8)) }),
            ).check(Schema.isMaxLength(32)),
          }),
        ).check(Schema.isMaxLength(16)),
      }),
    ).check(Schema.isMaxLength(24)),
  }),
  error: Schema.Never,
});

const position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const identifier = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512));
// Turn item IDs can nest provider, run and thread IDs. The cursor also embeds the last ID.
const recordId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2_048));
const cursor = Schema.String.check(Schema.isMaxLength(8_192));
/** Thread and execution evidence revision: `core:<metadata version 2>:<event sequence>`. */
const revision = Schema.String.check(Schema.isPattern(/^core:2:(?:0|[1-9][0-9]{0,15})$/));
/** Linked pull request revision: `core:<event sequence>`, independent of message traffic. */
const linkedPullRequestRevision = Schema.String.check(
  Schema.isPattern(/^core:(?:0|[1-9][0-9]{0,15})$/),
);
const limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }));

export const FeatureEvidenceDeclaration = Schema.Struct({
  /** Opt in to a bounded, read-only list from the invoking project's configured trackers. */
  openIssues: Schema.optionalKey(Schema.Literal(true)),
  /** Opt in to a bounded, read-only list of open pull requests in the project's repositories. */
  openPullRequests: Schema.optionalKey(Schema.Literal(true)),
  /** Opt in to listing and querying Git worktrees linked to the project's repositories. */
  projectWorktrees: Schema.optionalKey(Schema.Literal(true)),
  /** Opt in to file names and sizes in a project folder that is not in a Git repository. */
  projectFolder: Schema.optionalKey(Schema.Literal(true)),
  /** Require invocation-scoped repository exclusion decisions for query-v2 workers. */
  checkoutExclusions: Schema.optionalKey(Schema.Literal(true)),
  /** Require the bounded latest compaction read (version 3). */
  latestCompaction: Schema.optionalKey(Schema.Literal(true)),
  /** Opt in to `FeatureProjectEvidence` in operations and context: every thread of the project. */
  projectThreads: Schema.optionalKey(Schema.Literal(true)),
  /** Require support for filtering turn items to user and assistant messages before paging. */
  messageTurnItems: Schema.optionalKey(Schema.Literal(true)),
  /** Opt in to verifying exact file versions in the operation’s authorized checkout (v3). */
  checkpointFileVersions: Schema.optionalKey(Schema.Literal(true)),
  version: Schema.Literals(["1", "2", "3"]),
});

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

export const FeatureEvidenceKind = Schema.Literals([
  "thread",
  "message",
  "run",
  "turn-item",
  "node",
  "subagent",
  "runtime-request",
  "provider-thread",
]);
export type FeatureEvidenceKind = typeof FeatureEvidenceKind.Type;

export const FeatureEvidenceQuery = Schema.Struct({
  kind: FeatureEvidenceKind,
  runId: Schema.optionalKey(RunId),
  /**
   * Version 3: pending/running/waiting nodes and subagents; pending runtime requests;
   * queued/preparing/starting/running/waiting runs; active provider threads or native pending
   * background tasks. Stored statuses do not prove the enclosing run is still active.
   * Invalid for thread/message/turn-item. Absence includes settled records.
   */
  activeOnly: Schema.optionalKey(Schema.Literal(true)),
  /** Version 3, turn-item only. File changes include checkpoints. Active tools
   * include open edits, commands, searches and dynamic tools. Finished tools
   * exclude edits. Compactions and messages include every observed status. */
  turnItemFilter: Schema.optionalKey(
    Schema.Literals(["file-changes", "active-tools", "finished-tools", "compactions", "messages"]),
  ),
  /** Version 3, message only. Requires the evidence revision. Sender IDs describe provenance. */
  messageMetadata: Schema.optionalKey(Schema.Literal(true)),
  revision: Schema.optionalKey(revision),
  cursor: Schema.optionalKey(cursor),
  limit,
});
export type FeatureEvidenceQuery = typeof FeatureEvidenceQuery.Type;

const turnItemRecordRevision = Schema.NonEmptyString.check(Schema.isMaxLength(32));

const message = OrchestrationV2ConversationMessage.fields;
const messageMetadata = Schema.Struct({
  threadId: message.threadId,
  createdBy: message.createdBy,
  creationSource: message.creationSource,
  role: message.role,
  createdAt: IsoDateTime,
  senderThreadId: Schema.optionalKey(ThreadId),
  linkedSender: Schema.optionalKey(
    OrchestrationV2LinkedSender.mapFields(({ environmentId, threadId }) => ({
      environmentId,
      threadId,
    })),
  ),
});

export const FeatureEvidencePage = Schema.Struct({
  revision,
  watermark: position,
  items: Schema.Array(
    Schema.Struct({
      id: recordId,
      runId: Schema.NullOr(RunId),
      characters: position,
      message: Schema.optionalKey(messageMetadata),
      /** Opaque body revision on filtered tool, file and message turn item rows. Compare within the same binding and item ID. */
      recordRevision: Schema.optionalKey(turnItemRecordRevision),
      /** Available on filtered compaction rows without materializing the provider summary. */
      turnItemStatus: Schema.optionalKey(OrchestrationV2TurnItemStatus),
      turnItemUpdatedAt: Schema.optionalKey(IsoDateTime),
    }),
  ).check(Schema.isMaxLength(100)),
  nextCursor: Schema.NullOr(cursor),
  completeness: Schema.Literals(["complete", "more"]),
});
export type FeatureEvidencePage = typeof FeatureEvidencePage.Type;

export const FeatureLatestCompactionQuery = Schema.Struct({ revision });
export type FeatureLatestCompactionQuery = typeof FeatureLatestCompactionQuery.Type;

export const FeatureLatestCompaction = Schema.Union([
  Schema.TaggedStruct("absent", { revision }),
  Schema.TaggedStruct("unavailable", { revision }),
  Schema.TaggedStruct("ambiguous", { revision, updatedAt: IsoDateTime }),
  Schema.TaggedStruct("observed", {
    revision,
    updatedAt: IsoDateTime,
    status: OrchestrationV2TurnItemStatus,
    /** Null when the original provider instance cannot be established across restarts. */
    providerInstanceId: Schema.NullOr(ProviderInstanceId),
  }),
]);
export type FeatureLatestCompaction = typeof FeatureLatestCompaction.Type;

export const FeatureEvidenceRecordQuery = Schema.Struct({
  kind: FeatureEvidenceKind,
  id: recordId,
  revision,
  offset: position,
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8_192 })),
});
export type FeatureEvidenceRecordQuery = typeof FeatureEvidenceRecordQuery.Type;

export const FeatureEvidenceRecord = Schema.Struct({
  revision,
  encoding: Schema.Literal("orchestration-v2-json"),
  /** The matching body revision on version 3 turn-item chunks. */
  recordRevision: Schema.optionalKey(turnItemRecordRevision),
  json: Schema.String.check(Schema.isMaxLength(16_384)),
  characters: position,
  nextOffset: Schema.NullOr(position),
  completeness: Schema.Literals(["complete", "more"]),
});
export type FeatureEvidenceRecord = typeof FeatureEvidenceRecord.Type;

/** The most JSON one `readRecords` call returns, in the code points `characters` counts. */
export const FEATURE_EVIDENCE_RECORDS_MAX_CHARACTERS = 1_048_576;
export const FeatureEvidenceRecordsQuery = Schema.Struct({
  kind: FeatureEvidenceKind,
  ids: Schema.Array(recordId).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  revision,
});
export type FeatureEvidenceRecordsQuery = typeof FeatureEvidenceRecordsQuery.Type;

export const FeatureEvidenceRecords = Schema.Struct({
  revision,
  records: Schema.Array(
    Schema.Struct({
      id: recordId,
      json: Schema.String,
      characters: position,
      /** The matching body revision on version 3 turn items. */
      recordRevision: Schema.optionalKey(turnItemRecordRevision),
    }),
  ).check(Schema.isMaxLength(100)),
  omitted: Schema.Array(
    Schema.Struct({
      id: recordId,
      reason: Schema.Literals(["not-found", "too-large", "budget"]),
    }),
  ).check(Schema.isMaxLength(100)),
});
export type FeatureEvidenceRecords = typeof FeatureEvidenceRecords.Type;

export const FeatureEvidenceWorkspace = Schema.Struct({
  scope: PluginOperationScope,
  revision,
  /** Local PR link revision at the same snapshot, independent of message traffic (v2+). */
  linkedPullRequestRevision: Schema.optionalKey(linkedPullRequestRevision),
  watermark: position,
  projectTitle: Schema.String.check(Schema.isMaxLength(2_048)),
  threadTitle: Schema.String.check(Schema.isMaxLength(2_048)),
  workspaceRoot: Schema.String.check(Schema.isMaxLength(8_192)),
  cwd: Schema.String.check(Schema.isMaxLength(8_192)),
  worktreePath: Schema.NullOr(Schema.String.check(Schema.isMaxLength(8_192))),
  /** Git checkouts authorized for an invocation's repository-bound worker queries. */
  repositories: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: identifier,
        projectRepositoryId: Schema.optionalKey(identifier),
        name: Schema.String,
        root: Schema.String.check(Schema.isMaxLength(8_192)),
      }),
    ),
  ),
  branch: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024))),
  projectDeleted: Schema.Boolean,
  threadDeleted: Schema.Boolean,
  projectArchived: Schema.Boolean,
  threadArchived: Schema.Boolean,
});
export type FeatureEvidenceWorkspace = typeof FeatureEvidenceWorkspace.Type;

const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const FeatureCheckoutIdentity = Schema.Struct({
  /** SHA-256 of the UTF-8 canonical checkout root, distinct for linked worktrees. */
  digest: sha256,
  /** Opaque token for rechecking the physical checkout and project binding. */
  binding: sha256,
});
export type FeatureCheckoutIdentity = typeof FeatureCheckoutIdentity.Type;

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
      entityId: Schema.NullOr(recordId),
    }),
  ).check(Schema.isMaxLength(100)),
  nextSequence: position,
  throughSequence: position,
  prunedThroughSequence: position,
  completeness: Schema.Literals(["complete", "more", "resync-required"]),
});
export type FeatureEvidenceChanges = typeof FeatureEvidenceChanges.Type;

export const FeatureLinkedPullRequestQuery = Schema.Struct({
  linkKey: ThreadPullRequestKey,
  part: Schema.Literals(["detail", "activity", "checks"]),
});
export type FeatureLinkedPullRequestQuery = typeof FeatureLinkedPullRequestQuery.Type;

const gitObjectId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

export const FeatureCheckpointFileVersionQuery = Schema.Struct({
  revision,
  /** The binding returned by `readCheckoutIdentity` for this workspace revision. */
  checkoutBinding: sha256,
  /** A literal, checkout-relative Git path with forward slashes. */
  path: Schema.NonEmptyString.check(Schema.isMaxLength(4_096)),
  /** Git blob object ID of the exact bytes, computed without clean filters. */
  blobOid: gitObjectId,
});
export type FeatureCheckpointFileVersionQuery = typeof FeatureCheckpointFileVersionQuery.Type;

export const FeatureCheckpointFileVersion = Schema.Union([
  Schema.TaggedStruct("match", { observationId: sha256, capturedAt: IsoDateTime }),
  Schema.TaggedStruct("no-match", {}),
  Schema.TaggedStruct("partial", {}),
  Schema.TaggedStruct("stale", {}),
  Schema.TaggedStruct("unavailable", {}),
]);
export type FeatureCheckpointFileVersion = typeof FeatureCheckpointFileVersion.Type;

/** A commit the code host named for this part, or explicitly none. Never inferred from a branch. */
export const FeatureLinkedPullRequestRevision = Schema.Union([
  Schema.TaggedStruct("unknown", {}),
  Schema.TaggedStruct("reported", { sha: gitObjectId }),
]);
export type FeatureLinkedPullRequestRevision = typeof FeatureLinkedPullRequestRevision.Type;

/** Head and base resolved in a verified local checkout; a host report alone never attributes. */
export const FeatureRevisionAttribution = Schema.Struct({
  head: gitObjectId,
  base: gitObjectId,
  git: Schema.Struct({
    checkout: FeatureCheckoutIdentity,
    head: gitObjectId,
    /** Merge base of head with the base branch in that checkout. */
    base: gitObjectId,
    verifiedAt: IsoDateTime.check(Schema.isMaxLength(64)),
  }),
}).check(
  Schema.makeFilter(
    (attribution) =>
      attribution.git.head === attribution.head && attribution.git.base === attribution.base,
    { message: "Revision attribution disagrees with its Git evidence." },
  ),
);
export type FeatureRevisionAttribution = typeof FeatureRevisionAttribution.Type;

const reportedSha = (revision: FeatureLinkedPullRequestRevision) =>
  revision._tag === "reported" ? revision.sha : undefined;
const attributionMatches = (part: {
  readonly head: FeatureLinkedPullRequestRevision;
  readonly base: FeatureLinkedPullRequestRevision;
  readonly attribution?: FeatureRevisionAttribution;
}) =>
  part.attribution === undefined ||
  (reportedSha(part.head) === part.attribution.head &&
    (part.base._tag === "unknown" || part.base.sha === part.attribution.base));
const attributionMessage = {
  message: "Revision attribution must match the head and base the host reported.",
};

const linkedPullRequestSource = {
  revision: linkedPullRequestRevision,
  linkKey: ThreadPullRequestKey,
  /** Host read time for this part. Parts are read independently and may differ. */
  observedAt: IsoDateTime.check(Schema.isMaxLength(64)),
};
const attributedSource = {
  ...linkedPullRequestSource,
  base: FeatureLinkedPullRequestRevision,
  attribution: Schema.optionalKey(FeatureRevisionAttribution),
};
export const FeatureLinkedPullRequest = Schema.Union([
  Schema.Struct({
    ...attributedSource,
    part: Schema.Literal("detail"),
    /** Pull request head the host reported with this detail. */
    head: FeatureLinkedPullRequestRevision,
    value: PullRequestDetail,
  }).check(
    Schema.makeFilter(
      (part) => part.head._tag === "unknown" || part.value.headSha === part.head.sha,
      { message: "Reported head must equal the detail head." },
    ),
    Schema.makeFilter(attributionMatches, attributionMessage),
  ),
  Schema.Struct({
    ...linkedPullRequestSource,
    part: Schema.Literal("activity"),
    value: PullRequestActivity,
  }),
  Schema.Struct({
    ...attributedSource,
    part: Schema.Literal("checks"),
    /** Commit the checks ran on. Unknown when checks are unavailable. */
    head: FeatureLinkedPullRequestRevision,
    /** Pull request head when the checks were read. */
    currentHead: FeatureLinkedPullRequestRevision,
    headCurrency: Schema.Literals(["current", "superseded", "unknown"]),
    /** Null when the host could not read checks. */
    value: Schema.NullOr(PullRequestChecks),
  }).check(
    Schema.makeFilter(
      (part) =>
        part.head._tag === "unknown" ||
        (part.value !== null && part.value.headSha === part.head.sha),
      { message: "Reported check head must equal the head the checks ran on." },
    ),
    Schema.makeFilter(
      (part) => {
        const head = reportedSha(part.head);
        const current = reportedSha(part.currentHead);
        if (head === undefined || current === undefined) return part.headCurrency === "unknown";
        return part.headCurrency === (head === current ? "current" : "superseded");
      },
      { message: "Check head currency must follow the reported heads." },
    ),
    Schema.makeFilter(attributionMatches, attributionMessage),
  ),
]);
export type FeatureLinkedPullRequest = typeof FeatureLinkedPullRequest.Type;

/** Bound to an admitted invocation's environment, project and thread; no caller-selected scope.
 * A read without a revision, cursor or watermark starts a snapshot. It holds every step that started
 * or changed status at least 5 seconds ago. Streaming text, and steps of a thread that another plugin
 * is reading, can trail until T3 saves them, 10 seconds by default. */
export class FeatureEvidence extends Context.Service<
  FeatureEvidence,
  {
    /** Revision covers persisted project/thread state, not uncommitted filesystem contents. */
    readonly readWorkspace: Effect.Effect<FeatureEvidenceWorkspace, FeatureEvidenceError>;
    /** Resolve registered checkouts only for operations that need repository bindings. */
    readonly readWorkspaceWithRepositories?: Effect.Effect<
      FeatureEvidenceWorkspace,
      FeatureEvidenceError
    >;
    /** Resolve this workspace revision's Git checkout with no caller-supplied path. Compare
     * binding on a fresh read before use. Missing or unverified checkouts fail unavailable. */
    readonly readCheckoutIdentity?: (
      revision: string,
    ) => Effect.Effect<FeatureCheckoutIdentity, FeatureEvidenceError>;
    /**
     * Canonical records owned by this thread; inherited fork history is excluded. Ordered by id,
     * except nodes, which come in no set order and include the steps T3 does not store.
     * Version 3 adds execution records; a provider without appThreadId belongs through its owner node.
     * This scope owns its requests; node ancestry and initiatorThreadId (who asked) grant no authority.
     * runId filters apply only to message/run/turn-item/node/subagent.
     */
    readonly query: (
      query: FeatureEvidenceQuery,
    ) => Effect.Effect<FeatureEvidencePage, FeatureEvidenceError>;
    /** A match proves that an authorized checkpoint saved these bytes. It gives no authorship.
     * A no-match covers the retained checkpoints of this checkout and thread. */
    readonly readCheckpointFileVersion?: (
      query: FeatureCheckpointFileVersionQuery,
    ) => Effect.Effect<FeatureCheckpointFileVersion, FeatureEvidenceError>;
    /** The newest persisted compaction status at this revision. Same-time status conflicts
     * are ambiguous. Requires `evidence.latestCompaction` and version 3. */
    readonly readLatestCompaction?: (
      query: FeatureLatestCompactionQuery,
    ) => Effect.Effect<FeatureLatestCompaction, FeatureEvidenceError>;
    /**
     * Concatenate slices before decoding the public OrchestrationV2…Json schema for the kind.
     * Offsets count Unicode code points; follow nextOffset rather than JavaScript string.length.
     * A changed revision fails stale instead of combining content from two versions.
     */
    readonly readRecord: (
      query: FeatureEvidenceRecordQuery,
    ) => Effect.Effect<FeatureEvidenceRecord, FeatureEvidenceError>;
    /**
     * Whole records from one snapshot. Absent on hosts that predate it: fall back to readRecord.
     * Each distinct id is in records or omitted, both in request order. `budget` means the call
     * was full, so ask again; the first record that is not `too-large` always fits. Read a
     * `too-large` record, over 1,048,576 characters, in slices with readRecord.
     */
    readonly readRecords?: (
      query: FeatureEvidenceRecordsQuery,
    ) => Effect.Effect<FeatureEvidenceRecords, FeatureEvidenceError>;
    /**
     * Durable metadata catch-up through a fixed watermark, including deletion/workspace changes.
     * Version 3 includes coalesced execution-owner invalidations, not a replay of every mutation.
     * A running turn's records appear once each, at their latest save.
     * Resync-required after pruning or incomplete coverage means rebuild before advancing.
     */
    readonly readChanges: (
      query: FeatureEvidenceChangesQuery,
    ) => Effect.Effect<FeatureEvidenceChanges, FeatureEvidenceError>;
    /**
     * V2+ uses host credentials and cache. Compare with workspace.linkedPullRequestRevision.
     * Message traffic leaves this revision stable. Parts have independent times and truncation.
     * Null checks are unavailable. Heads the host did not name stay unknown. Attribution to a
     * head and base carries the Git evidence from readCheckoutIdentity's checkout that verified it.
     */
    readonly readLinkedPullRequest: (
      query: FeatureLinkedPullRequestQuery,
    ) => Effect.Effect<FeatureLinkedPullRequest, FeatureEvidenceError>;
  }
>()("@t3tools/plugin-api/featureEvidence") {}

export const FeatureProjectEvidenceDeclaration = Schema.Struct({
  version: Schema.Literals(["1", "2"]),
});

export const FeatureProjectEvidenceChangesQuery = Schema.Struct({
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_096))),
  limit,
});
export type FeatureProjectEvidenceChangesQuery = typeof FeatureProjectEvidenceChangesQuery.Type;

export const FeatureProjectEvidenceChanges = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      sequence: position,
      subject: Schema.Literals(["thread", "project"]),
      eventType: Schema.String.check(Schema.isMaxLength(128)),
      threadId: Schema.NullOr(ThreadId),
      membership: Schema.Literals(["present", "removed"]),
    }),
  ).check(Schema.isMaxLength(100)),
  cursor: Schema.String.check(Schema.isMaxLength(4_096)),
  watermark: position,
  completeness: Schema.Literals(["complete", "more", "resync-required"]),
});
export type FeatureProjectEvidenceChanges = typeof FeatureProjectEvidenceChanges.Type;

/**
 * Canonical reads for one admitted project worker, or for an operation or context contributor whose
 * release declares `projectThreads`. A cursor belongs to its reader and survives restarts: a worker's
 * cursor is refused elsewhere. Operations and context end at their deadline, so only a worker should
 * wait on `awaitChange`.
 */
export class FeatureProjectEvidence extends Context.Service<
  FeatureProjectEvidence,
  {
    /**
     * Every read rechecks project membership. Declaration 1 grants thread evidence 2;
     * declaration 2 grants thread evidence 3, including execution records, active queries and
     * message metadata.
     */
    readonly thread: (
      threadId: ThreadId,
    ) => Effect.Effect<FeatureEvidence["Service"], FeatureEvidenceError>;
    /**
     * Rebuild missing/expired cursors from current worktrees before persisting; consume empty `more` pages.
     * Removed membership deletes derived data without granting access to the departed thread.
     * Version 2 includes coalesced execution invalidations, not a full execution event log.
     * Changes beyond a pinned watermark appear in the next window.
     */
    readonly readChanges: (
      query: FeatureProjectEvidenceChangesQuery,
    ) => Effect.Effect<FeatureProjectEvidenceChanges, FeatureEvidenceError>;
    /**
     * Interruptible, coalesced wake hint after a completed read. It wakes within 5 seconds of a step
     * that starts or changes status, and for streaming text when T3 saves it. A hint may concern another
     * project: drain readChanges again and persist its cursor before waiting; never spin on it.
     */
    readonly awaitChange: (cursor: string) => Effect.Effect<void, FeatureEvidenceError>;
  }
>()("@t3tools/plugin-api/featureEvidence/FeatureProjectEvidence") {}

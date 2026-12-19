import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  FeatureEvidenceChanges,
  FeatureEvidenceChangesQuery,
  FeatureEvidencePage,
  FeatureEvidenceQuery,
  FeatureEvidenceRecord,
  FeatureEvidenceRecordQuery,
  FeatureEvidenceWorkspace,
  FeatureLinkedPullRequest,
  FeatureLinkedPullRequestQuery,
  FeatureProjectEvidenceChanges,
  FeatureProjectEvidenceChangesQuery,
} from "./featureEvidence.ts";

const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, input: unknown) => {
  const decoded = Schema.decodeUnknownSync(schema)(input);
  const encoded = Schema.encodeSync(schema)(decoded);
  expect(Schema.decodeUnknownSync(schema)(encoded)).toEqual(decoded);
  return { decoded, encoded };
};
const rejects = (schema: Schema.Codec<unknown, unknown>, input: unknown) =>
  expect(() => Schema.decodeUnknownSync(schema)(input)).toThrow();

const head = "a".repeat(40);
const newerHead = "b".repeat(40);
const base = "c".repeat(40);
const checkout = { digest: "d".repeat(64), binding: "e".repeat(64) };
const linkKey = { host: "github.com", repository: "acme/widgets", number: 7 };
const unknown = { _tag: "unknown" } as const;
const reported = (sha: string) => ({ _tag: "reported", sha }) as const;
const attribution = (attributedHead = head, attributedBase = base) => ({
  head: attributedHead,
  base: attributedBase,
  git: { checkout, head: attributedHead, base: attributedBase, verifiedAt: "2026-12-18T10:05:00Z" },
});

const detailValue = (headSha?: string) => ({
  provider: "github",
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: ["merge"],
    search: true,
    review: { inlineComment: true, reply: true, resolve: true, verdicts: ["approve"] },
    reviewers: { request: true, listCandidates: true },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: ["approve"],
    requestReviewers: true,
  },
  projectId: "project-1",
  projectTitle: "Widgets",
  workspaceRoot: "/work/widgets",
  repository: "acme/widgets",
  number: 7,
  title: "Add widgets",
  body: "",
  url: "https://github.com/acme/widgets/pull/7",
  author: null,
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  ...(headSha === undefined ? {} : { headSha }),
  baseBranch: "main",
  createdAt: "2026-12-18T09:00:00Z",
  updatedAt: "2026-12-18T09:30:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: false, rebase: false },
});
const detail = (overrides: Record<string, unknown> = {}) => ({
  revision: "core:41",
  linkKey,
  observedAt: "2026-12-18T10:00:00Z",
  part: "detail",
  head: unknown,
  base: unknown,
  value: detailValue(),
  ...overrides,
});
const checksValue = (headSha?: string) => ({
  ...(headSha === undefined ? {} : { headSha }),
  observedAt: 1_765_000_000_000,
  state: "open",
  checks: [{ name: "ci", status: "success", description: null, url: null }],
});
const checks = (overrides: Record<string, unknown> = {}) => ({
  revision: "core:41",
  linkKey,
  observedAt: "2026-12-18T10:01:00Z",
  part: "checks",
  head: reported(head),
  currentHead: reported(head),
  headCurrency: "current",
  base: unknown,
  value: checksValue(head),
  ...overrides,
});
const activity = (overrides: Record<string, unknown> = {}) => ({
  revision: "core:41",
  linkKey,
  observedAt: "2026-12-18T10:02:00Z",
  part: "activity",
  value: {
    comments: [],
    commentCount: 250,
    commentsTruncated: true,
    reviewThreadsTruncated: true,
    reviewThreads: [],
    commits: [],
  },
  ...overrides,
});

describe("linked pull request revision provenance", () => {
  it("keeps an unreported head and base explicitly unknown through a round trip", () => {
    const { decoded, encoded } = roundTrip(FeatureLinkedPullRequest, detail());
    expect(decoded).toMatchObject({ head: unknown, base: unknown });
    expect(encoded).toMatchObject({ head: unknown, base: unknown });
    expect((decoded.value as { headSha?: string }).headSha).toBeUndefined();
    expect("attribution" in decoded).toBe(false);
  });

  it("keeps unknown even when the host reported a head it did not name for the wrapper", () => {
    const { decoded } = roundTrip(FeatureLinkedPullRequest, detail({ value: detailValue(head) }));
    expect(decoded).toMatchObject({ head: unknown });
  });

  it("refuses a reported head the detail does not carry or contradicts", () => {
    rejects(FeatureLinkedPullRequest, detail({ head: reported(head) }));
    rejects(
      FeatureLinkedPullRequest,
      detail({ head: reported(head), value: detailValue(newerHead) }),
    );
    rejects(FeatureLinkedPullRequest, checks({ value: checksValue(newerHead) }));
    rejects(FeatureLinkedPullRequest, checks({ value: checksValue() }));
  });

  it("refuses a reported revision that is not a full Git object ID", () => {
    rejects(
      FeatureLinkedPullRequest,
      detail({ head: reported("abc123"), value: detailValue("abc123") }),
    );
    rejects(FeatureLinkedPullRequest, detail({ base: reported("main") }));
    rejects(FeatureLinkedPullRequest, detail({ head: { _tag: "inferred", sha: head } }));
    const sha256Head = "f".repeat(64);
    roundTrip(
      FeatureLinkedPullRequest,
      detail({ head: reported(sha256Head), value: detailValue(sha256Head) }),
    );
  });

  it("attributes a check only with matching independent Git evidence", () => {
    const { decoded } = roundTrip(FeatureLinkedPullRequest, checks({ attribution: attribution() }));
    expect(decoded).toMatchObject({ attribution: attribution() });

    const { git: _git, ...withoutEvidence } = attribution();
    rejects(FeatureLinkedPullRequest, checks({ attribution: withoutEvidence }));
    const { checkout: _checkout, ...gitWithoutCheckout } = attribution().git;
    rejects(
      FeatureLinkedPullRequest,
      checks({ attribution: { ...attribution(), git: gitWithoutCheckout } }),
    );
    rejects(
      FeatureLinkedPullRequest,
      checks({ attribution: { ...attribution(), git: { ...attribution().git, head: newerHead } } }),
    );
    rejects(
      FeatureLinkedPullRequest,
      checks({ attribution: { ...attribution(), git: { ...attribution().git, base: head } } }),
    );
  });

  it("refuses attribution to a head the host did not report for that check", () => {
    rejects(
      FeatureLinkedPullRequest,
      checks({
        head: unknown,
        currentHead: unknown,
        headCurrency: "unknown",
        attribution: attribution(),
      }),
    );
    rejects(FeatureLinkedPullRequest, checks({ attribution: attribution(newerHead) }));
    rejects(
      FeatureLinkedPullRequest,
      checks({ base: reported(newerHead), attribution: attribution() }),
    );
    roundTrip(
      FeatureLinkedPullRequest,
      checks({ base: reported(base), attribution: attribution() }),
    );
  });

  it("attributes a patch through detail only with matching Git evidence", () => {
    const attributed = detail({
      head: reported(head),
      value: detailValue(head),
      attribution: attribution(),
    });
    roundTrip(FeatureLinkedPullRequest, attributed);
    rejects(FeatureLinkedPullRequest, { ...attributed, head: unknown });
    const { git: _git, ...withoutEvidence } = attribution();
    rejects(FeatureLinkedPullRequest, { ...attributed, attribution: withoutEvidence });
    // Activity never carries an attribution; decoding drops one rather than passing it on.
    const { decoded } = roundTrip(
      FeatureLinkedPullRequest,
      activity({ attribution: attribution() }),
    );
    expect("attribution" in decoded).toBe(false);
  });

  it("distinguishes checks for a superseded head from checks for the current head", () => {
    const current = roundTrip(FeatureLinkedPullRequest, checks()).decoded;
    const superseded = roundTrip(
      FeatureLinkedPullRequest,
      checks({
        currentHead: reported(newerHead),
        headCurrency: "superseded",
        attribution: attribution(),
      }),
    ).decoded;
    expect(current).toMatchObject({ headCurrency: "current" });
    expect(superseded).toMatchObject({
      headCurrency: "superseded",
      head: reported(head),
      currentHead: reported(newerHead),
    });

    rejects(FeatureLinkedPullRequest, checks({ currentHead: reported(newerHead) }));
    rejects(FeatureLinkedPullRequest, checks({ headCurrency: "superseded" }));
    rejects(FeatureLinkedPullRequest, checks({ currentHead: unknown }));
    roundTrip(FeatureLinkedPullRequest, checks({ currentHead: unknown, headCurrency: "unknown" }));
  });
});

describe("linked pull request availability, truncation and observation", () => {
  it("represents missing checks without a head or attribution", () => {
    const missing = checks({ head: unknown, headCurrency: "unknown", value: null });
    const { decoded } = roundTrip(FeatureLinkedPullRequest, missing);
    expect(decoded).toMatchObject({ value: null, head: unknown, currentHead: reported(head) });

    rejects(FeatureLinkedPullRequest, {
      ...missing,
      head: reported(head),
      headCurrency: "current",
    });
    rejects(FeatureLinkedPullRequest, { ...missing, attribution: attribution() });
  });

  it("preserves truncated activity markers and counts", () => {
    const { decoded, encoded } = roundTrip(FeatureLinkedPullRequest, activity());
    expect(decoded.value).toMatchObject({
      commentCount: 250,
      commentsTruncated: true,
      reviewThreadsTruncated: true,
    });
    expect(encoded).toMatchObject({ value: { commentsTruncated: true } });
  });

  it("keeps each part's observation time distinct and required", () => {
    const parts = [detail(), activity(), checks()].map(
      (part) => roundTrip(FeatureLinkedPullRequest, part).decoded.observedAt,
    );
    expect(parts).toEqual(["2026-12-18T10:00:00Z", "2026-12-18T10:02:00Z", "2026-12-18T10:01:00Z"]);
    const decodedChecks = roundTrip(FeatureLinkedPullRequest, checks()).decoded;
    expect((decodedChecks.value as { observedAt?: number }).observedAt).toBe(1_765_000_000_000);

    const { observedAt: _observedAt, ...withoutTime } = activity();
    rejects(FeatureLinkedPullRequest, withoutTime);
    rejects(FeatureLinkedPullRequest, activity({ observedAt: "x".repeat(65) }));
  });

  it("rejects an unknown part on the query and the response", () => {
    roundTrip(FeatureLinkedPullRequestQuery, { linkKey, part: "checks" });
    rejects(FeatureLinkedPullRequestQuery, { linkKey, part: "diff" });
    rejects(FeatureLinkedPullRequest, activity({ part: "diff" }));
  });
});

describe("evidence revision strings", () => {
  const scope = { environmentId: "env-1", projectId: "project-1", threadId: "thread-1" };
  const workspace = (overrides: Record<string, unknown>) => ({
    scope,
    revision: "core:2:17",
    watermark: 17,
    projectTitle: "Widgets",
    threadTitle: "Thread",
    workspaceRoot: "/work/widgets",
    cwd: "/work/widgets",
    worktreePath: null,
    branch: null,
    projectDeleted: false,
    threadDeleted: false,
    projectArchived: false,
    threadArchived: false,
    ...overrides,
  });
  const page = (revision: string) => ({
    revision,
    watermark: 0,
    items: [],
    nextCursor: null,
    completeness: "complete",
  });

  it("accepts thread and execution revisions only in core:2:<sequence> form", () => {
    for (const revision of ["core:2:0", "core:2:17", `core:2:${Number.MAX_SAFE_INTEGER}`]) {
      roundTrip(FeatureEvidencePage, page(revision));
    }
    for (const revision of [
      "core:17",
      "core:2:",
      "core:2:01",
      "core:2:-1",
      "core:3:17",
      "",
      " core:2:1",
      "core:2:1 ",
    ]) {
      rejects(FeatureEvidencePage, page(revision));
    }
    rejects(FeatureEvidencePage, page(`core:2:${"9".repeat(17)}`));
    roundTrip(FeatureEvidenceRecordQuery, {
      kind: "message",
      id: "m",
      revision: "core:2:3",
      offset: 0,
      limit: 1,
    });
    rejects(FeatureEvidenceRecordQuery, {
      kind: "message",
      id: "m",
      revision: "core:3",
      offset: 0,
      limit: 1,
    });
    rejects(FeatureEvidenceQuery, {
      kind: "message",
      messageMetadata: true,
      revision: "core:3",
      limit: 1,
    });
  });

  it("accepts linked pull request revisions only in core:<sequence> form", () => {
    for (const revision of ["core:0", "core:41"]) {
      roundTrip(FeatureLinkedPullRequest, activity({ revision }));
    }
    for (const revision of ["core:2:41", "core:", "core:041", "pr:41", "core:4a"]) {
      rejects(FeatureLinkedPullRequest, activity({ revision }));
    }
  });

  it("keeps the workspace thread and linked pull request revisions in their own kinds", () => {
    const { decoded } = roundTrip(
      FeatureEvidenceWorkspace,
      workspace({ linkedPullRequestRevision: "core:12" }),
    );
    expect(decoded).toMatchObject({ revision: "core:2:17", linkedPullRequestRevision: "core:12" });
    rejects(FeatureEvidenceWorkspace, workspace({ revision: "core:17" }));
    rejects(FeatureEvidenceWorkspace, workspace({ linkedPullRequestRevision: "core:2:12" }));
  });
});

describe("evidence bounds", () => {
  it("bounds query page sizes", () => {
    for (const limit of [1, 100]) roundTrip(FeatureEvidenceQuery, { kind: "thread", limit });
    for (const limit of [0, 101, 1.5]) rejects(FeatureEvidenceQuery, { kind: "thread", limit });
    rejects(FeatureEvidenceChangesQuery, { afterSequence: 0, limit: 101 });
    rejects(FeatureEvidenceChangesQuery, { afterSequence: -1, limit: 1 });
    rejects(FeatureProjectEvidenceChangesQuery, { limit: 101 });
    roundTrip(FeatureEvidenceRecordQuery, {
      kind: "run",
      id: "r",
      revision: "core:2:1",
      offset: 0,
      limit: 8_192,
    });
    rejects(FeatureEvidenceRecordQuery, {
      kind: "run",
      id: "r",
      revision: "core:2:1",
      offset: 0,
      limit: 8_193,
    });
  });

  it("bounds cursors, identifiers and record text", () => {
    roundTrip(FeatureEvidenceQuery, { kind: "thread", cursor: "c".repeat(8_192), limit: 1 });
    rejects(FeatureEvidenceQuery, { kind: "thread", cursor: "c".repeat(8_193), limit: 1 });
    rejects(FeatureProjectEvidenceChangesQuery, { cursor: "c".repeat(4_097), limit: 1 });
    rejects(FeatureEvidenceRecordQuery, {
      kind: "run",
      id: "r".repeat(2_049),
      revision: "core:2:1",
      offset: 0,
      limit: 1,
    });
    rejects(FeatureEvidenceRecordQuery, {
      kind: "run",
      id: "",
      revision: "core:2:1",
      offset: 0,
      limit: 1,
    });
    const record = (json: string) => ({
      revision: "core:2:1",
      encoding: "orchestration-v2-json",
      json,
      characters: json.length,
      nextOffset: null,
      completeness: "complete",
    });
    roundTrip(FeatureEvidenceRecord, record("x".repeat(16_384)));
    rejects(FeatureEvidenceRecord, record("x".repeat(16_385)));
  });

  it("bounds item counts on pages and change feeds", () => {
    const item = (index: number) => ({ id: `item-${index}`, runId: null, characters: 0 });
    const page = (count: number) => ({
      revision: "core:2:1",
      watermark: 1,
      items: Array.from({ length: count }, (_, index) => item(index)),
      nextCursor: null,
      completeness: "more",
    });
    roundTrip(FeatureEvidencePage, page(100));
    rejects(FeatureEvidencePage, page(101));
    const changes = (count: number) => ({
      items: Array.from({ length: count }, (_, index) => ({
        sequence: index,
        subject: "thread",
        eventType: "thread.created",
        entityId: null,
      })),
      nextSequence: count,
      throughSequence: count,
      prunedThroughSequence: 0,
      completeness: "complete",
    });
    roundTrip(FeatureEvidenceChanges, changes(100));
    rejects(FeatureEvidenceChanges, changes(101));
    const projectChanges = (count: number) => ({
      items: Array.from({ length: count }, (_, index) => ({
        sequence: index,
        subject: "project",
        eventType: "project.updated",
        threadId: null,
        membership: "present",
      })),
      cursor: "c",
      watermark: count,
      completeness: "complete",
    });
    roundTrip(FeatureProjectEvidenceChanges, projectChanges(100));
    rejects(FeatureProjectEvidenceChanges, projectChanges(101));
  });
});

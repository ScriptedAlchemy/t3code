import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "effect-rstest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PullRequestOperationError,
  type PullRequestChecks,
  type PullRequestDetail,
  type PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";

const scope = {
  environmentId: EnvironmentId.make("pr-evidence-environment"),
  projectId: ProjectId.make("pr-evidence-project"),
  threadId: ThreadId.make("pr-evidence-thread"),
};
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const timestamp = DateTime.formatIso(now);
const linkKey = { host: "github.com", repository: "example/repo", number: 7 };
const link: ThreadPullRequestLink = {
  ...linkKey,
  url: "https://github.com/example/repo/pull/7",
  source: "manual",
  linkedAt: timestamp,
  snapshot: null,
  stack: null,
};
const providerInstanceId = ProviderInstanceId.make("pr-evidence-provider");
const thread: OrchestrationV2AppThread = {
  id: scope.threadId,
  projectId: scope.projectId,
  title: "PR evidence thread",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "fixture" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: "feature",
  worktreePath: "/workspace/project-feature",
  pullRequests: [link],
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: scope.threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
};
const detail: PullRequestDetail = {
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: false,
    actions: [],
    mergeMethods: [],
    search: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: scope.projectId,
  projectTitle: "PR evidence project",
  workspaceRoot: "/workspace/project",
  repository: link.repository,
  number: link.number,
  title: "Linked PR",
  body: "Provider-owned description",
  url: link.url,
  author: null,
  state: "open",
  isDraft: false,
  mergeability: "unknown",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "a".repeat(40),
  baseBranch: "main",
  createdAt: timestamp,
  updatedAt: timestamp,
  observedAt: 123,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
};
const activity: Effect.Success<ReturnType<Reads["activity"]>> = {
  activityObservedAt: 122,
  comments: [],
  commentCount: 201,
  commentsTruncated: false,
  nextRemarks: { commentsAfter: "earlier-comments", reviewsAfter: null },
  reviewThreadsTruncated: true,
  reviewThreads: [],
  commits: [],
};
const checks: PullRequestChecks = {
  state: "open",
  observedAt: 124,
  checks: [{ name: "build", status: "pending", description: null, url: null }],
};
type Reads = Pick<
  PullRequestService.PullRequestService["Service"],
  "detail" | "activity" | "checks"
>;
const reads: Reads = {
  detail: () => Effect.succeed(detail),
  activity: () => Effect.succeed(activity),
  checks: () => Effect.succeed(checks),
};
const stores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const identity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(scope.environmentId),
});
const layer = (service: Reads | null = reads) =>
  FeatureEvidenceHost.layer.pipe(
    Layer.provide(
      service === null
        ? Layer.empty
        : Layer.succeed(
            PullRequestService.PullRequestService,
            service as PullRequestService.PullRequestService["Service"],
          ),
    ),
    Layer.provideMerge(stores),
    Layer.provide(identity),
  );
const commit = Effect.fn("LinkedPullRequestEvidenceTest.commit")(function* (
  change: OrchestrationV2DomainEvent,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* events.appendAgentEvents({ events: [change] });
      yield* projections.apply(change);
    }),
  );
});
const createProject = Effect.fn("LinkedPullRequestEvidenceTest.createProject")(function* (
  projectId = scope.projectId,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const created = yield* events.appendProjectEvent({
    eventId: EventId.make(`created:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    occurredAt: timestamp,
    type: "project.created",
    payload: {
      projectId,
      title: "PR evidence project",
      workspaceRoot: "/workspace/project",
      defaultModelSelection: null,
      scripts: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  });
  yield* projects.apply(created);
});
const seed = Effect.gen(function* () {
  yield* createProject();
  yield* commit({
    id: EventId.make("thread-created"),
    threadId: scope.threadId,
    occurredAt: now,
    type: "thread.created",
    payload: thread,
  });
});
const changeThread = (id: string, patch: Partial<OrchestrationV2AppThread>) =>
  commit({
    id: EventId.make(id),
    threadId: scope.threadId,
    occurredAt: now,
    type: "thread.metadata-updated",
    payload: { ...thread, ...patch },
  });

const setLinks = (id: string, pullRequests: ReadonlyArray<ThreadPullRequestLink>) =>
  commit({
    id: EventId.make(id),
    threadId: scope.threadId,
    occurredAt: now,
    type: "thread.pull-request-synced",
    payload: { ...thread, pullRequests },
  });

const deleteThread = commit({
  id: EventId.make("thread-deleted"),
  threadId: scope.threadId,
  occurredAt: now,
  type: "thread.deleted",
  payload: { ...thread, deletedAt: now },
});

const streamMessage = commit({
  id: EventId.make("message-updated"),
  threadId: scope.threadId,
  occurredAt: now,
  type: "message.updated",
  payload: {
    id: MessageId.make("streaming-message"),
    threadId: scope.threadId,
    runId: null,
    nodeId: null,
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "Still active",
    attachments: [],
    streaming: true,
    createdAt: now,
    updatedAt: now,
  },
});

describe("canonical linked pull request evidence", () => {
  it.effect("keeps each part's observation time and leaves unverified revisions unknown", () => {
    const { headSha: _headSha, ...withoutHead } = detail;
    return Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const observed: FeatureEvidenceHost.LinkedPullRequestSource[] = [];
      const workspace = yield* evidence.readWorkspace;
      const [metadata, conversation, status] = yield* Effect.forEach(
        ["detail", "activity", "checks"] as const,
        (part) => evidence.readLinkedPullRequest({ linkKey, part }),
      ).pipe(
        Effect.provideService(FeatureEvidenceHost.LinkedPullRequestObservation, {
          record: (source) => observed.push(source),
        }),
      );
      const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
      // Without a host-named head the detail reports none, and no part infers a base.
      expect(metadata).toMatchObject({
        part: "detail",
        observedAt: iso(123),
        head: { _tag: "unknown" },
        base: { _tag: "unknown" },
        value: { observedAt: 123 },
      });
      expect(metadata!.value).not.toHaveProperty("headSha");
      expect(metadata).not.toHaveProperty("attribution");
      expect(conversation).toMatchObject({
        part: "activity",
        observedAt: iso(122),
        value: {
          commentsTruncated: true,
          reviewThreadsTruncated: true,
          commentCount: 201,
        },
      });
      expect(conversation!.value).not.toHaveProperty("nextRemarks");
      // The seeded head is the PR's current head, never the commit the checks ran on.
      expect(status).toMatchObject({
        part: "checks",
        observedAt: iso(124),
        head: { _tag: "unknown" },
        currentHead: { _tag: "reported", sha: "a".repeat(40) },
        headCurrency: "unknown",
        base: { _tag: "unknown" },
        value: checks,
      });
      expect(status!.value).not.toHaveProperty("headSha");
      expect(
        new Set([metadata!.observedAt, conversation!.observedAt, status!.observedAt]).size,
      ).toBe(3);
      expect(status!.value).not.toHaveProperty("baseSha");
      expect(observed).toEqual(
        [metadata, conversation, status].map(() => ({
          scope,
          linkKey,
          revision: workspace.linkedPullRequestRevision,
          binding: {
            workspaceRoot: detail.workspaceRoot,
            worktreePath: thread.worktreePath,
            branch: thread.branch,
            linkedAt: link.linkedAt,
            url: link.url,
            source: link.source,
          },
        })),
      );
    }).pipe(
      Effect.provide(
        layer({
          ...reads,
          detail: () => Effect.succeed(withoutHead),
          checks: () => Effect.succeed({ ...checks, headSha: "a".repeat(40) }),
        }),
      ),
    );
  });

  it.effect.each([
    ["current", "a".repeat(40)],
    ["superseded", "b".repeat(40)],
  ] as const)(
    "reports %s checks only at the commits their own reply named",
    ([currency, target]) => {
      const revisions = { targetSha: target, baseSha: "c".repeat(40) };
      return Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
        const metadata = yield* evidence.readLinkedPullRequest({ linkKey, part: "detail" });
        const status = yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" });
        expect(metadata).toMatchObject({ base: { _tag: "reported", sha: "d".repeat(40) } });
        expect(status).toMatchObject({
          head: { _tag: "reported", sha: target },
          currentHead: { _tag: "reported", sha: "a".repeat(40) },
          headCurrency: currency,
          base: { _tag: "reported", sha: "c".repeat(40) },
          value: { headSha: target, revisions },
        });
      }).pipe(
        Effect.provide(
          layer({
            ...reads,
            detail: () =>
              Effect.succeed({
                ...detail,
                checksRevisions: { targetSha: "a".repeat(40), baseSha: "d".repeat(40) },
              }),
            checks: () => Effect.succeed({ ...checks, headSha: "a".repeat(40), revisions }),
          }),
        ),
      );
    },
  );

  it.effect.each(["detail", "activity", "checks"] as const)(
    "reads %s only from the admitted project and visible host link",
    (part) => {
      const calls: PullRequestRef[] = [];
      const record = (reference: PullRequestRef) => Effect.sync(() => calls.push(reference));
      return Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
        for (const wrong of [
          { ...linkKey, host: "other.example" },
          { ...linkKey, number: 8 },
        ]) {
          expect(
            (yield* evidence.readLinkedPullRequest({ linkKey: wrong, part }).pipe(Effect.flip))
              .reason,
          ).toBe("not-found");
        }
        expect(calls).toEqual([]);
        const initial = yield* evidence.readLinkedPullRequest({
          linkKey: { ...linkKey, host: "GITHUB.COM" },
          part,
        });
        expect(calls).toEqual([{ ...linkKey, projectId: scope.projectId, allowStale: false }]);
        // A full head the host named with the detail is reported exactly; nothing else is.
        if (initial.part === "detail")
          expect(initial.head).toEqual({ _tag: "reported", sha: "a".repeat(40) });
        yield* setLinks("hide", [{ ...link, source: "stack-dismissed" }]);
        expect(
          (yield* evidence.readLinkedPullRequest({ linkKey, part }).pipe(Effect.flip)).reason,
        ).toBe("not-found");
        yield* setLinks("unlink", []);
        expect(
          (yield* evidence.readLinkedPullRequest({ linkKey, part }).pipe(Effect.flip)).reason,
        ).toBe("not-found");
        yield* setLinks("relink", [link]);
        expect((yield* evidence.readLinkedPullRequest({ linkKey, part })).revision).not.toBe(
          initial.revision,
        );
        expect(calls).toHaveLength(2);
      }).pipe(
        Effect.provide(
          layer({
            detail: (reference) => record(reference).pipe(Effect.as(detail)),
            activity: (reference) => record(reference).pipe(Effect.as(activity)),
            checks: (reference) => record(reference).pipe(Effect.as(null)),
          }),
        ),
      );
    },
  );

  it.effect.each(["unlink", "move", "worktree", "delete", "revoke", "unlink-relink"] as const)(
    "discards an in-flight provider response after %s without holding the database transaction",
    (mode) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let current = true;
        return yield* Effect.gen(function* () {
          yield* seed;
          const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
          const evidence = host.bind({
            scope,
            version: "2",
            isCurrent: Effect.sync(() => current),
          });
          const fiber = yield* evidence
            .readLinkedPullRequest({ linkKey, part: "checks" })
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(started);
          if (mode === "revoke") current = false;
          else if (mode === "move") {
            const projectId = ProjectId.make("new-project");
            yield* createProject(projectId);
            yield* changeThread("move", { projectId });
          } else if (mode === "worktree")
            yield* changeThread("new-worktree", { worktreePath: "/workspace/other" });
          else if (mode === "delete") yield* deleteThread;
          else {
            yield* setLinks("unlink", []);
            if (mode === "unlink-relink") yield* setLinks("relink", [link]);
          }
          yield* Deferred.succeed(release, undefined);
          const outcome = yield* Fiber.join(fiber);
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome))
            expect(outcome.failure.reason).toBe(
              mode === "move" || mode === "delete" ? "invalid-scope" : "stale",
            );
        }).pipe(
          Effect.provide(
            layer({
              ...reads,
              checks: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(checks),
                ),
            }),
          ),
        );
      }),
  );

  it.effect("cancels the underlying provider read when its caller is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, version: "2", isCurrent: Effect.succeed(true) });
        const fiber = yield* evidence
          .readLinkedPullRequest({ linkKey, part: "checks" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        expect(yield* Deferred.isDone(cancelled)).toBe(true);
      }).pipe(
        Effect.provide(
          layer({
            ...reads,
            checks: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Deferred.succeed(cancelled, undefined)),
              ),
          }),
        ),
      );
    }),
  );

  it.effect("allows message traffic while a linked PR read is in flight", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, version: "2", isCurrent: Effect.succeed(true) });
        const before = yield* evidence.readLinkedPullRequest({ linkKey, part: "detail" });
        const fiber = yield* evidence
          .readLinkedPullRequest({ linkKey, part: "checks" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* streamMessage;
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(fiber);
        expect(result.value).toEqual(checks);
        expect(result.revision).toBe(before.revision);
        expect((yield* evidence.readWorkspace).linkedPullRequestRevision).toBe(before.revision);
        yield* setLinks("unlink-after-checks", []);
        expect((yield* evidence.readWorkspace).linkedPullRequestRevision).not.toBe(before.revision);
        const legacy = host.bind({ scope, version: "1", isCurrent: Effect.succeed(true) });
        expect(yield* legacy.readWorkspace).not.toHaveProperty("linkedPullRequestRevision");
      }).pipe(
        Effect.provide(
          layer({
            ...reads,
            checks: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(checks),
              ),
          }),
        ),
      );
    }),
  );

  it.effect("preserves unavailable checks and removes provider error details", () =>
    Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = host.bind({ scope, version: "2", isCurrent: Effect.succeed(true) });
      expect((yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" })).value).toBeNull();
      const failed = yield* evidence
        .readLinkedPullRequest({ linkKey, part: "activity" })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("unavailable");
      expect(JSON.stringify(failed)).not.toContain("provider-private-detail");
      expect(
        (yield* evidence.readLinkedPullRequest({ linkKey, part: "detail" }).pipe(Effect.flip))
          .reason,
      ).toBe("internal");
    }).pipe(
      Effect.provide(
        layer({
          detail: () => Effect.succeed({ ...detail, repository: "different/repo" }),
          checks: () => Effect.succeed(null),
          activity: () =>
            Effect.fail(
              new PullRequestOperationError({
                operation: "activity",
                detail: "provider-private-detail",
              }),
            ),
        }),
      ),
    ),
  );

  it.effect("requires explicit evidence v2 and reports an absent PR host service", () =>
    Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      expect(
        (yield* host
          .bind({ scope, isCurrent: Effect.succeed(true) })
          .readLinkedPullRequest({ linkKey, part: "detail" })
          .pipe(Effect.flip)).reason,
      ).toBe("undeclared");
      expect(
        (yield* host
          .bind({ scope, version: "2", isCurrent: Effect.succeed(true) })
          .readLinkedPullRequest({ linkKey, part: "detail" })
          .pipe(Effect.flip)).reason,
      ).toBe("unavailable");
    }).pipe(Effect.provide(layer(null))),
  );
});

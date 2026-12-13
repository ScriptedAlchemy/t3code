import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  PullRequestOperationError,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type PullRequestActivity,
  type PullRequestChecks,
  type PullRequestDetail,
  type PullRequestRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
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
const activity: PullRequestActivity = {
  activityObservedAt: 122,
  comments: [],
  commentCount: 201,
  commentsTruncated: true,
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
const layer = (service: Reads | null = reads) =>
  Layer.merge(FeatureEvidenceHost.layer, ContextDeliveryStore.layer).pipe(
    Layer.provide(
      service === null
        ? Layer.empty
        : Layer.succeed(
            PullRequestService.PullRequestService,
            service as PullRequestService.PullRequestService["Service"],
          ),
    ),
    Layer.provideMerge(stores),
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(scope.environmentId),
      }),
    ),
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
  it.effect.each(["detail", "activity", "checks"] as const)(
    "rechecks %s against the link at delivery even when the same link returns",
    (part) =>
      Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
        const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sources: ContextDeliveryStore.ContextSourceRevision[] = [];
        const pluginId = "example/link";
        const observed = yield* evidence.readLinkedPullRequest({ linkKey, part }).pipe(
          Effect.provideService(FeatureEvidenceHost.LinkedPullRequestObservation, {
            record: (source) => sources.push({ ...source, pluginId }),
          }),
        );
        expect(sources).toMatchObject([{ pluginId, scope, linkKey }]);
        expect(observed.revision).toBe((yield* evidence.readWorkspace).revision);
        const workspace = {
          pluginId,
          scope,
          evidenceVersion: "3" as const,
          revision: observed.revision,
        };
        expect(yield* deliveries.checkSources([...sources, workspace])).toEqual([]);
        yield* streamMessage;
        expect(yield* deliveries.checkSources([...sources, workspace])).toEqual([workspace]);
        yield* changeThread("unlink", { pullRequests: [] });
        expect(yield* deliveries.checkSources(sources)).toEqual(sources);
        yield* changeThread("relink", { pullRequests: [link] });
        expect(yield* deliveries.checkSources(sources)).toEqual(sources);
      }).pipe(Effect.provide(layer({ ...reads, checks: () => Effect.succeed(null) }))),
  );

  it.effect(
    "uses host routing and preserves independent provider freshness and partial activity",
    () => {
      const calls: PullRequestRef[] = [];
      const record = <A>(input: PullRequestRef, value: A) =>
        Effect.sync(() => {
          calls.push(input);
          return value;
        });
      return Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const worker = host.bindProject({
          projectId: scope.projectId,
          workerId: "correlator",
          isCurrent: Effect.succeed(true),
        });
        const evidence = yield* worker.thread(scope.threadId);
        const workspace = yield* evidence.readWorkspace;
        const gotDetail = yield* evidence.readLinkedPullRequest({
          linkKey: { ...linkKey, repository: "Example/Repo" },
          part: "detail",
        });
        expect(gotDetail).toEqual({
          revision: workspace.revision,
          linkKey,
          part: "detail",
          value: detail,
        });
        expect(yield* evidence.readLinkedPullRequest({ linkKey, part: "activity" })).toEqual({
          revision: workspace.revision,
          linkKey,
          part: "activity",
          value: activity,
        });
        expect(yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" })).toEqual({
          revision: workspace.revision,
          linkKey,
          part: "checks",
          value: checks,
        });
        expect(calls).toEqual(
          Array.from({ length: 3 }, () => ({
            ...linkKey,
            projectId: scope.projectId,
            allowStale: false,
          })),
        );
        expect(Object.isFrozen(gotDetail)).toBe(true);
        expect(Object.isFrozen(gotDetail.value)).toBe(true);
      }).pipe(
        Effect.provide(
          layer({
            detail: (input) => record(input, detail),
            activity: (input) => record(input, activity),
            checks: (input) => record(input, checks),
          }),
        ),
      );
    },
  );

  it.effect("delivers each part's commits only as that part's own reply names them", () => {
    const checksRevisions = { targetSha: "b".repeat(40), baseSha: "c".repeat(40) };
    const fresh = { targetSha: "d".repeat(40), baseSha: "e".repeat(40) };
    return Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const gotDetail = yield* evidence.readLinkedPullRequest({ linkKey, part: "detail" });
      const gotChecks = yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" });
      expect(gotDetail.part === "detail" && gotDetail.value.checksRevisions).toEqual(
        checksRevisions,
      );
      expect(gotDetail.part === "detail" && gotDetail.value.headSha).toBe("a".repeat(40));
      expect(gotChecks.part === "checks" && gotChecks.value?.revisions).toEqual(fresh);
      expect(JSON.stringify(gotChecks)).not.toContain("a".repeat(40));
    }).pipe(
      Effect.provide(
        layer({
          detail: () => Effect.succeed({ ...detail, checksRevisions }),
          activity: () => Effect.succeed(activity),
          checks: () => Effect.succeed({ ...checks, revisions: fresh }),
        }),
      ),
    );
  });

  it.effect("refuses a checks reply whose commits are not full commit ids", () =>
    Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const error = yield* evidence
        .readLinkedPullRequest({ linkKey, part: "checks" })
        .pipe(Effect.flip);
      expect(error.reason).toBe("internal");
    }).pipe(
      Effect.provide(
        layer({
          ...reads,
          checks: () => Effect.succeed({ ...checks, revisions: { targetSha: "abc123" } }),
        }),
      ),
    ),
  );

  it.effect("does not grant access to unlinked, hidden or caller-selected host references", () => {
    let calls = 0;
    return Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = host.bind({ scope, version: "2", isCurrent: Effect.succeed(true) });
      for (const key of [
        { ...linkKey, host: "other.example" },
        { ...linkKey, number: 8 },
      ]) {
        expect(
          (yield* evidence
            .readLinkedPullRequest({ linkKey: key, part: "checks" })
            .pipe(Effect.flip)).reason,
        ).toBe("not-found");
      }
      expect(
        (yield* host
          .bind({ scope, version: "1", isCurrent: Effect.succeed(true) })
          .readLinkedPullRequest({ linkKey, part: "checks" })
          .pipe(Effect.flip)).reason,
      ).toBe("undeclared");
      expect(
        (yield* host
          .bind({
            scope: { ...scope, projectId: ProjectId.make("other-project") },
            version: "2",
            isCurrent: Effect.succeed(true),
          })
          .readLinkedPullRequest({ linkKey, part: "checks" })
          .pipe(Effect.flip)).reason,
      ).toBe("invalid-scope");
      yield* changeThread("hide-link", { pullRequests: [{ ...link, source: "stack-dismissed" }] });
      expect(
        (yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" }).pipe(Effect.flip))
          .reason,
      ).toBe("not-found");
      yield* changeThread("unlink", { pullRequests: [] });
      expect(
        (yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" }).pipe(Effect.flip))
          .reason,
      ).toBe("not-found");
      expect(calls).toBe(0);
    }).pipe(
      Effect.provide(
        layer({
          ...reads,
          checks: () =>
            Effect.sync(() => {
              calls++;
              return checks;
            }),
        }),
      ),
    );
  });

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
          else if (mode === "delete") yield* changeThread("delete", { deletedAt: now });
          else {
            yield* changeThread("unlink", { pullRequests: [] });
            if (mode === "unlink-relink") yield* changeThread("relink", { pullRequests: [link] });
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
        const before = yield* evidence.readWorkspace;
        const fiber = yield* evidence
          .readLinkedPullRequest({ linkKey, part: "checks" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* streamMessage;
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(fiber);
        expect(result.value).toEqual(checks);
        expect(result.revision).not.toBe(before.revision);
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

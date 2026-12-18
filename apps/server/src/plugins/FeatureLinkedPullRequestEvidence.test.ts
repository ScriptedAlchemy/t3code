import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  PullRequestOperationError,
  RunAttemptId,
  RunId,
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
import type { FeatureContextImplementation } from "@t3tools/plugin-api/feature-context";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ContextCoordinator from "./ContextCoordinator.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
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
const identity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(scope.environmentId),
});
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
    Layer.provide(identity),
  );
const coordinatorLayer = (failChecks: boolean) =>
  ContextCoordinator.layer.pipe(
    Layer.provideMerge(ContextRegistry.layer),
    Layer.provideMerge(
      layer({
        ...reads,
        checks: () =>
          failChecks
            ? Effect.fail(
                new PullRequestOperationError({
                  operation: "checks",
                  detail: "fixture unavailable",
                }),
              )
            : Effect.succeed(null),
      }),
    ),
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

const contributor = (
  pluginId: string,
  policy: "required" | "optional",
  order: number,
  collect: FeatureContextImplementation["collect"],
  revalidate: FeatureContextImplementation["revalidate"],
  host: FeatureEvidenceHost.FeatureEvidenceHost["Service"],
): Omit<ContextRegistry.ContextRegistration, "closed"> => {
  const declaration = {
    localId: "context",
    version: 1,
    policy,
    order,
    maxTokens: 256,
    phases: ["start"] as const,
  };
  return {
    pluginId,
    releaseId: "pr-evidence-fixture",
    generation: pluginId,
    declaration,
    implementation: { declaration, collect, revalidate },
    evidenceVersion: "3",
    evidence: (scope, isCurrent) => host.bind({ scope, isCurrent, version: "3" }),
    invocation: ({ scope }) => ({
      scope,
      readDomainSnapshot: () => Effect.die("Unexpected domain read"),
      readDeliveries: Effect.die("Unexpected receipt read"),
      readNativeSession: Effect.die("Unexpected native session read"),
      queryDeliveries: () => Effect.die("Unexpected delivery query"),
      readDeliveryObservations: () => Effect.die("Unexpected delivery observation"),
    }),
    isCurrent: () => true,
  };
};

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
        expect(sources).toEqual([{ pluginId, scope, linkKey, revision: observed.revision }]);
        const workspace = {
          pluginId,
          scope,
          evidenceVersion: "3" as const,
          revision: (yield* evidence.readWorkspace).revision,
        };
        expect(yield* deliveries.checkSources([...sources, workspace])).toEqual([]);
        yield* streamMessage;
        expect(yield* deliveries.checkSources([...sources, workspace])).toEqual([workspace]);
        yield* setLinks("unlink", []);
        expect(yield* deliveries.checkSources(sources)).toEqual(sources);
        yield* setLinks("relink", [link]);
        expect(yield* deliveries.checkSources(sources)).toEqual(sources);
        const refreshed = yield* evidence.readLinkedPullRequest({ linkKey, part });
        expect(refreshed.revision).not.toBe(observed.revision);
        expect(
          yield* deliveries.checkSources([
            { pluginId, scope, linkKey, revision: refreshed.revision },
          ]),
        ).toEqual([]);
      }).pipe(Effect.provide(layer({ ...reads, checks: () => Effect.succeed(null) }))),
  );

  const lateChanges = [
    "unlink",
    "replace-link",
    "move-project",
    "move-worktree",
    "delete",
    "revoke",
    "revoke-turn",
    "unlink-relink",
    "pr-only-message",
    "mixed-message",
    "mixed-unlink",
    "fallback-unlink",
    "fallback-message",
  ] as const;
  it.effect.each(
    lateChanges.flatMap((change) =>
      (["required", "optional"] as const).map((policy) => ({ change, policy })),
    ),
  )("dispatches $change with a $policy PR contributor", ({ change, policy }) =>
    Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const coordinator = yield* ContextCoordinator.ContextCoordinator;
      const registry = yield* ContextRegistry.ContextRegistry;
      const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
      const activation = yield* Scope.fork(yield* Effect.scope);
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let laterChecks = 0;
      let turnCurrent = true;
      let collectedRevision: string | undefined;
      const first = contributor(
        "example/pr",
        policy,
        0,
        () =>
          Effect.gen(function* () {
            const evidence = yield* FeatureEvidence;
            if (change.startsWith("fallback-")) {
              const error = yield* evidence
                .readLinkedPullRequest({ linkKey, part: "checks" })
                .pipe(Effect.flip);
              expect(error.reason).toBe("unavailable");
              collectedRevision = "fallback";
              return [
                {
                  localId: "pr",
                  sourceId: "pr/7",
                  sourceRevision: collectedRevision,
                  text: "Linked PR context with checks unavailable",
                },
              ];
            }
            const pr = yield* evidence.readLinkedPullRequest({ linkKey, part: "detail" });
            const activity = yield* evidence.readLinkedPullRequest({ linkKey, part: "activity" });
            const checks = yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" });
            expect([activity.revision, checks.revision]).toEqual([pr.revision, pr.revision]);
            if (change.startsWith("mixed-")) yield* evidence.readWorkspace;
            collectedRevision = pr.revision;
            return [
              {
                localId: "pr",
                sourceId: "pr/7",
                sourceRevision: pr.revision,
                text: "Linked PR context",
              },
            ];
          }),
        () => Effect.succeed(true),
        host,
      );
      const second = contributor(
        "example/policy",
        "required",
        1,
        () =>
          Effect.succeed([
            {
              localId: "policy",
              sourceId: "policy",
              sourceRevision: "1",
              text: "Independent policy context",
            },
          ]),
        () =>
          Effect.gen(function* () {
            if (++laterChecks === 2) {
              yield* Deferred.succeed(paused, undefined);
              yield* Deferred.await(resume);
            }
            return true;
          }),
        host,
      );
      yield* registry.configure({
        format: 1,
        plugins: [first, second].map(({ pluginId, releaseId, declaration }) => ({
          enabled: true,
          release: {
            format: 6,
            pluginId,
            releaseId,
            hostApiVersion: "1",
            effectVersion: "4.1.6",
            reactVersion: "19.2.4",
            contexts: [declaration],
            operations: [],
            contributions: [],
            artifacts: {
              node: {
                entry: "https://plugins.example.test/context/mf-manifest.json",
                expose: "./context",
              },
            },
          },
        })),
      });
      yield* registry.register(first).pipe(Scope.provide(activation));
      yield* registry.register(second);
      yield* registry.finish;

      const sent: string[] = [];
      const pending = yield* coordinator
        .deliver(
          {
            turn: {
              projectId: scope.projectId,
              threadId: scope.threadId,
              runId: RunId.make("pr-run"),
              attemptId: RunAttemptId.make("pr-attempt"),
              messageId: MessageId.make("pr-message"),
              providerThreadId: ProviderThreadId.make("pr-provider-thread"),
              phase: "start",
              text: "Review linked PR",
            },
            budgetBytes: 4096,
            isCurrent: Effect.sync(() => turnCurrent),
          },
          (context) => Effect.sync(() => sent.push(context)),
          () => "unsent",
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(paused);
      switch (change) {
        case "mixed-unlink":
          yield* streamMessage;
          yield* setLinks("unlink", []);
          break;
        case "fallback-unlink":
        case "unlink":
          yield* setLinks("unlink", []);
          break;
        case "replace-link":
          yield* setLinks("replace", [
            {
              ...link,
              repository: "example/moved",
              url: "https://github.com/example/moved/pull/7",
            },
          ]);
          break;
        case "move-project": {
          const projectId = ProjectId.make("moved-project");
          yield* createProject(projectId);
          yield* changeThread("move-project", { projectId });
          break;
        }
        case "move-worktree":
          yield* changeThread("move-worktree", { worktreePath: "/workspace/other" });
          break;
        case "delete":
          yield* deleteThread;
          break;
        case "revoke":
          yield* Scope.close(activation, Exit.void);
          break;
        case "revoke-turn":
          turnCurrent = false;
          break;
        case "unlink-relink":
          yield* setLinks("unlink", []);
          yield* setLinks("relink", [link]);
          break;
        case "fallback-message":
        case "pr-only-message":
        case "mixed-message":
          yield* streamMessage;
          break;
      }
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(pending);
      const receipts = yield* deliveries.read(scope);
      const prCurrent = change === "pr-only-message" || change === "fallback-message";
      const rejected = change === "revoke-turn" || (!prCurrent && policy === "required");
      if (rejected) {
        expect(Result.isFailure(result) && result.failure).toMatchObject({
          reason: "stale",
          ...(change === "revoke-turn" ? {} : { pluginId: first.pluginId }),
        });
        expect(sent).toEqual([]);
        expect(receipts.map(({ status }) => status)).toEqual(["unsent"]);
      } else {
        expect(Result.isSuccess(result)).toBe(true);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain("Independent policy context");
        expect(sent[0]?.includes("Linked PR context")).toBe(prCurrent);
        const plan = receipts.find(({ status }) => status === "accepted")?.plan;
        expect(plan?.map(({ pluginId }) => pluginId)).toEqual(
          prCurrent ? [first.pluginId, second.pluginId] : [second.pluginId],
        );
        if (prCurrent) expect(plan?.[0]?.items[0]?.sourceRevision).toBe(collectedRevision);
      }
    }).pipe(Effect.provide(coordinatorLayer(change.startsWith("fallback-"))), Effect.scoped),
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
        const gotDetail = yield* evidence.readLinkedPullRequest({
          linkKey: { ...linkKey, repository: "Example/Repo" },
          part: "detail",
        });
        expect(gotDetail).toEqual({
          revision: expect.any(String),
          linkKey,
          part: "detail",
          value: detail,
        });
        yield* streamMessage;
        expect(yield* evidence.readLinkedPullRequest({ linkKey, part: "activity" })).toEqual({
          revision: gotDetail.revision,
          linkKey,
          part: "activity",
          value: activity,
        });
        expect(yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" })).toEqual({
          revision: gotDetail.revision,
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

  it.effect("keeps the head and checks base unknown when their replies omit them", () => {
    const { headSha: _, ...withoutHead } = detail;
    const targetSha = "b".repeat(40);
    return Effect.gen(function* () {
      yield* seed;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const gotDetail = yield* evidence.readLinkedPullRequest({ linkKey, part: "detail" });
      expect(gotDetail).toMatchObject({ part: "detail", value: withoutHead });
      expect(gotDetail.value).not.toHaveProperty("headSha");
      const gotChecks = yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" });
      expect(gotChecks.part === "checks" && gotChecks.value?.revisions).toEqual({ targetSha });
    }).pipe(
      Effect.provide(
        layer({
          ...reads,
          detail: () => Effect.succeed(withoutHead),
          checks: () => Effect.succeed({ ...checks, revisions: { targetSha } }),
        }),
      ),
    );
  });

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

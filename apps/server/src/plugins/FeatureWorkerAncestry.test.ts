import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "effect-rstest";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  authorizeWorkerRead,
  WorkerReadAuthorityError,
  type WorkerReadRecords,
  type WorkerReadRequest,
} from "./FeatureWorkerAncestry.ts";
import type { DescendantReadConsent } from "./featureWorkerReadAdmission.ts";

type StoreError = ProjectionStore.ProjectionStoreV2Error | ProjectStore.ProjectStoreV2Error;

const environmentId = EnvironmentId.make("environment:ancestry");
const projectId = ProjectId.make("project:ancestry");
const at = "2026-11-01T00:00:00.000Z";
const now = DateTime.makeUnsafe(at);
const operation = {
  pluginId: "example/worker",
  releaseId: "worker-v1",
  generation: "generation-1",
  operationId: "inspect",
  operationVersion: "1",
};
const consent: DescendantReadConsent = {
  hop: "local",
  admitted: operation,
  requested: operation,
  declared: true,
};

const layer = Layer.merge(ProjectStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(SqlitePersistence.layerMemory),
);

let sequence = 0;
const nextEvent = (name: string) => EventId.make(`event:${name}:${++sequence}`);

const records = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    sequence: 1,
    eventId: nextEvent("project"),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Ancestry project",
      workspaceRoot: "/workspace/ancestry",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const put = (thread: OrchestrationV2AppThread) =>
    threads.apply(threadCreatedEvent(nextEvent(thread.id), thread));
  const update = (
    thread: OrchestrationV2AppThread,
    type: "thread.archived" | "thread.metadata-updated" | "thread.deleted",
  ) =>
    threads.apply({
      id: nextEvent(`${thread.id}:${type}`),
      type,
      threadId: thread.id,
      occurredAt: now,
      payload: thread,
    });
  /** A subagent below `parent`, or a root when `parent` is null. */
  const create = Effect.fn("FeatureWorkerAncestryTest.create")(function* (
    name: string,
    parent: OrchestrationV2AppThread | null,
    overrides: Partial<OrchestrationV2AppThread> = {},
  ) {
    const id = ThreadId.make(name);
    const thread = makeThread(id, now, {
      projectId,
      worktreePath: `/worktrees/${name}`,
      lineage: {
        parentThreadId: parent?.id ?? null,
        relationshipToParent: parent === null ? null : "subagent",
        rootThreadId: parent?.lineage.rootThreadId ?? id,
      },
      ...overrides,
    });
    yield* put(thread);
    return thread;
  });
  let current = true;
  const source: WorkerReadRecords<StoreError> = {
    findThread: (id) => threads.findThread(id),
    findProject: (id) => projects.get(id).pipe(Effect.map(Option.getOrNull)),
    isCurrent: () => current,
  };
  const project = Option.getOrThrow(yield* projects.get(projectId));
  const request = (
    invoking: OrchestrationV2AppThread,
    target?: OrchestrationV2AppThread,
    overrides: Partial<WorkerReadRequest> = {},
  ): WorkerReadRequest => ({
    scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
    environmentId,
    requestedEnvironmentId: environmentId,
    project,
    invoking,
    ...(target === undefined ? {} : { target, consent }),
    ...overrides,
  });
  return {
    create,
    put,
    update,
    source,
    request,
    revoke: () => {
      current = false;
    },
  };
});

// root ─┬─ parent ─┬─ invoking ── child ── grandchild
//       │          └─ sibling ── nephew
//       └─ uncle
const tree = Effect.gen(function* () {
  const fixture = yield* records;
  const root = yield* fixture.create("root", null);
  const parent = yield* fixture.create("parent", root);
  const invoking = yield* fixture.create("invoking", parent);
  const child = yield* fixture.create("child", invoking);
  const grandchild = yield* fixture.create("grandchild", child, { worktreePath: null });
  const sibling = yield* fixture.create("sibling", parent);
  const nephew = yield* fixture.create("nephew", sibling);
  const uncle = yield* fixture.create("uncle", root);
  return { ...fixture, root, parent, invoking, child, grandchild, sibling, nephew, uncle };
});

const verdict = (authority: { readonly admission: unknown }) => authority.admission;

describe("authorizeWorkerRead against the canonical store", () => {
  it.effect("admits subagent descendants at any depth from stored lineage", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      const child = yield* authorizeWorkerRead(t.source, t.request(t.invoking, t.child));
      expect(child.admission).toEqual({ admitted: true, checkout: "/worktrees/child" });
      yield* child.verify;
      const deep = yield* authorizeWorkerRead(t.source, t.request(t.invoking, t.grandchild));
      expect(deep.admission).toEqual({ admitted: true, checkout: "/workspace/ancestry" });
      yield* deep.verify;
    }).pipe(Effect.provide(layer)),
  );

  it.effect("admits the invoking thread's own checkout without ancestry", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      const own = yield* authorizeWorkerRead(t.source, t.request(t.invoking));
      expect(own.admission).toEqual({ admitted: true, checkout: "/worktrees/invoking" });
      yield* own.verify;
    }).pipe(Effect.provide(layer)),
  );

  it.effect("denies itself, its parent, its root, a sibling, a nephew and an uncle", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      for (const target of [t.invoking, t.parent, t.root, t.sibling, t.nephew, t.uncle]) {
        const denied = yield* authorizeWorkerRead(t.source, t.request(t.invoking, target));
        expect(verdict(denied), target.id).toEqual({ admitted: false, reason: "not-paired" });
        const verified = yield* Effect.exit(denied.verify);
        expect(Exit.isFailure(verified)).toBe(true);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("denies a stored cycle, including one through the invoking thread", () =>
    Effect.gen(function* () {
      const t = yield* records;
      const loopRoot = ThreadId.make("loop-root");
      const a = makeThread(ThreadId.make("loop-a"), now, {
        projectId,
        lineage: {
          parentThreadId: ThreadId.make("loop-b"),
          relationshipToParent: "subagent",
          rootThreadId: loopRoot,
        },
      });
      const b = makeThread(ThreadId.make("loop-b"), now, {
        projectId,
        lineage: { parentThreadId: a.id, relationshipToParent: "subagent", rootThreadId: loopRoot },
      });
      const below = makeThread(ThreadId.make("loop-below"), now, {
        projectId,
        lineage: { parentThreadId: b.id, relationshipToParent: "subagent", rootThreadId: loopRoot },
      });
      yield* t.put(a);
      yield* t.put(b);
      yield* t.put(below);
      for (const [invoking, target] of [
        [a, b],
        [b, a],
        [a, below],
        [b, below],
      ] as const) {
        const denied = yield* authorizeWorkerRead(t.source, t.request(invoking, target));
        expect(verdict(denied)).toEqual({ admitted: false, reason: "not-paired" });
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("denies a recreated thread that reuses the invoking thread's id", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      const admitted = yield* authorizeWorkerRead(t.source, t.request(t.invoking, t.child));
      expect(admitted.admission.admitted).toBe(true);
      // Same id, newer record: the old invocation must not read through the replacement.
      const replacement = {
        ...t.invoking,
        createdAt: DateTime.makeUnsafe("2026-11-02T00:00:00.000Z"),
      };
      yield* t.put(replacement);
      const stale = yield* Effect.flip(admitted.verify);
      expect(stale).toEqual(new WorkerReadAuthorityError({ reason: "stale" }));
      const again = yield* authorizeWorkerRead(t.source, t.request(t.invoking, t.child));
      expect(verdict(again)).toEqual({ admitted: false, reason: "not-paired" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("denies a target in another environment even with a colliding thread id", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      const denied = yield* authorizeWorkerRead(
        t.source,
        t.request(t.invoking, t.child, {
          requestedEnvironmentId: EnvironmentId.make("environment:peer"),
        }),
      );
      expect(verdict(denied)).toEqual({ admitted: false, reason: "invalid-scope" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    ["archived", "thread.archived", { archivedAt: now }],
    ["moved", "thread.metadata-updated", { worktreePath: "/worktrees/moved" }],
    ["switched branch", "thread.metadata-updated", { branch: "feature/other" }],
    ["deleted", "thread.deleted", { deletedAt: now }],
  ] as const)("refuses a query after the target was %s", ([, type, patch]) =>
    Effect.gen(function* () {
      const t = yield* tree;
      const admitted = yield* authorizeWorkerRead(t.source, t.request(t.invoking, t.child));
      yield* admitted.verify;
      yield* t.update({ ...t.child, ...patch } as OrchestrationV2AppThread, type);
      expect(yield* Effect.flip(admitted.verify)).toEqual(
        new WorkerReadAuthorityError({ reason: "stale" }),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a query after a thread between the two was archived", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      const admitted = yield* authorizeWorkerRead(t.source, t.request(t.invoking, t.grandchild));
      yield* admitted.verify;
      yield* t.update({ ...t.child, archivedAt: now }, "thread.archived");
      expect(yield* Effect.flip(admitted.verify)).toEqual(
        new WorkerReadAuthorityError({ reason: "stale" }),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses after the invocation is revoked, before or after the reply", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      const admitted = yield* authorizeWorkerRead(t.source, t.request(t.invoking, t.child));
      let queried = 0;
      const query = Effect.gen(function* () {
        yield* admitted.verify;
        queried++;
        t.revoke();
        yield* admitted.verify;
        return "reply";
      });
      expect(yield* Effect.flip(query)).toEqual(new WorkerReadAuthorityError({ reason: "stale" }));
      expect(queried).toBe(1);
      expect(yield* Effect.flip(admitted.verify)).toEqual(
        new WorkerReadAuthorityError({ reason: "stale" }),
      );
      const late = yield* Effect.flip(
        authorizeWorkerRead(t.source, t.request(t.invoking, t.child)),
      );
      expect(late).toEqual(new WorkerReadAuthorityError({ reason: "stale" }));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("cancellation during the ancestry read yields no admission", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      const entered = yield* Deferred.make<void>();
      const blocked: WorkerReadRecords<StoreError> = {
        ...t.source,
        findThread: (id) =>
          id === t.invoking.id
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : t.source.findThread(id),
      };
      const fiber = yield* Effect.forkChild(
        authorizeWorkerRead(blocked, t.request(t.invoking, t.grandchild)),
      );
      yield* Deferred.await(entered);
      const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
      expect(Exit.hasInterrupts(exit)).toBe(true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a principal without filesystem read and an undeclared operation", () =>
    Effect.gen(function* () {
      const t = yield* tree;
      const narrow = yield* authorizeWorkerRead(
        t.source,
        t.request(t.invoking, t.child, { scopes: [AuthOrchestrationReadScope] }),
      );
      expect(verdict(narrow)).toEqual({ admitted: false, reason: "forbidden" });
      const undeclared = yield* authorizeWorkerRead(
        t.source,
        t.request(t.invoking, t.child, { consent: { ...consent, declared: false } }),
      );
      expect(verdict(undeclared)).toEqual({ admitted: false, reason: "not-consented" });
      const secondHop = yield* authorizeWorkerRead(
        t.source,
        t.request(t.child, t.grandchild, { consent: { ...consent, hop: "descendant" } }),
      );
      expect(verdict(secondHop)).toEqual({ admitted: false, reason: "second-hop" });
      const otherVersion = yield* authorizeWorkerRead(
        t.source,
        t.request(t.invoking, t.child, {
          consent: { ...consent, requested: { ...operation, operationVersion: "2" } },
        }),
      );
      expect(verdict(otherVersion)).toEqual({ admitted: false, reason: "incompatible" });
    }).pipe(Effect.provide(layer)),
  );
});

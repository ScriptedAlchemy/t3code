import { describe, expect, it } from "effect-rstest";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckoutGit from "./FeatureCheckoutGit.ts";
import {
  makeWorkerQueryChannel,
  type ReadCheckoutFiles,
  type WorkerQuery,
} from "./workerQueryChannel.ts";

type Json = Parameters<WorkerQuery>[2];
type Request = {
  id: number;
  worktreePath: string | null;
  repositoryRoot?: string;
  input: Json;
};

const makeWorker = Effect.fnUntraced(function* ({
  idleTimeout,
  limit = 1024,
  readFiles,
}: { idleTimeout?: "1 minute"; limit?: number; readFiles?: ReadCheckoutFiles } = {}) {
  const owner = yield* Scope.fork(yield* Effect.scope);
  const startCount = yield* Queue.unbounded<{
    resourceId: string;
    frames: Queue.Queue<Json, FeatureResourceError | Cause.Done>;
    stopped: Deferred.Deferred<void>;
  }>();
  const requests = yield* Queue.unbounded<string>();
  let launches = 0;
  const query = makeWorkerQueryChannel({
    owner,
    ...(idleTimeout === undefined ? {} : { idleTimeout }),
    readFilesFor: () => readFiles,
    limitFor: (id) => (id === "query" || id === "other" ? limit : undefined),
    start: (resourceId, lines) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const frames = yield* Queue.unbounded<Json, FeatureResourceError | Cause.Done>();
          const stopped = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
          yield* Stream.runForEach(lines, (line) => Queue.offer(requests, line)).pipe(
            Effect.forkScoped,
          );
          launches++;
          yield* Queue.offer(startCount, { resourceId, frames, stopped });
          return Stream.fromQueue(frames);
        }),
      ),
  });
  const takeRequest = Queue.take(requests).pipe(
    Effect.map((line) => {
      expect(line.endsWith("\n")).toBe(true);
      return JSON.parse(line) as Request;
    }),
  );
  return {
    owner,
    query,
    started: Queue.take(startCount),
    takeRequest,
    requests,
    launches: () => launches,
  };
});

const expectError = Effect.fnUntraced(function* <A>(
  effect: Effect.Effect<A, FeatureResourceError>,
  code: FeatureResourceError["code"],
) {
  const error = yield* Effect.flip(effect);
  expect(error).toBeInstanceOf(FeatureResourceError);
  expect(error.code).toBe(code);
});

const answer = Effect.fnUntraced(function* (
  worker: Effect.Success<ReturnType<typeof makeWorker>>,
  resourceId = "query",
) {
  const caller = yield* worker.query(resourceId, null, null).pipe(Effect.forkChild);
  const session = yield* worker.started;
  const request = yield* worker.takeRequest;
  yield* Queue.offer(session.frames, { id: request.id, value: "fresh" });
  expect(yield* Fiber.join(caller)).toBe("fresh");
  return { session, request };
});

describe("workerQueryChannel", () => {
  it.effect("serializes requests and sends each root on the same worker", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const first = yield* worker
        .query("query", "/checkout/one", "first", "/repos/one")
        .pipe(Effect.forkChild);
      const session = yield* worker.started;
      const firstRequest = yield* worker.takeRequest;
      const second = yield* worker
        .query("query", null, "second", "/repos/two")
        .pipe(Effect.forkChild({ startImmediately: true }));
      expect(yield* Queue.size(worker.requests)).toBe(0);
      expect(firstRequest).toEqual({
        id: 1,
        worktreePath: "/checkout/one",
        repositoryRoot: "/repos/one",
        input: "first",
      });
      yield* Queue.offer(session.frames, { id: firstRequest.id, value: "first reply" });
      expect(yield* Fiber.join(first)).toBe("first reply");
      const secondRequest = yield* worker.takeRequest;
      expect(secondRequest).toEqual({
        id: 2,
        worktreePath: null,
        repositoryRoot: "/repos/two",
        input: "second",
      });
      yield* Queue.offer(session.frames, { id: secondRequest.id, value: null });
      expect(yield* Fiber.join(second)).toBeNull();
      expect(worker.launches()).toBe(1);
    }),
  );

  it.effect("validates JSON and the UTF-8 line budget before launching", () =>
    Effect.gen(function* () {
      const limit = new TextEncoder().encode(
        JSON.stringify({ id: 1, worktreePath: null, input: "é" }) + "\n",
      ).byteLength;
      const worker = yield* makeWorker({ limit });
      yield* expectError(worker.query("unknown", null, null), "unavailable");
      yield* expectError(worker.query("query", null, Number.NaN), "invalid-input");
      yield* expectError(worker.query("query", null, "éé"), "invalid-input");
      yield* expectError(worker.query("query", null, "é", "/root"), "invalid-input");
      expect(worker.launches()).toBe(0);
      const caller = yield* worker.query("query", null, "é").pipe(Effect.forkChild);
      const session = yield* worker.started;
      const request = yield* worker.takeRequest;
      expect(request).toEqual({ id: 4, worktreePath: null, input: "é" });
      yield* Queue.offer(session.frames, { id: request.id, value: true });
      expect(yield* Fiber.join(caller)).toBe(true);
    }),
  );

  it.effect("rejects mismatched and malformed replies and relaunches after each", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const badFrames = [
        (id: number) => ({ id: id + 1, value: "misrouted" }),
        (id: number) => ({ id }),
        (id: number) => ({ id, value: "unexpected field", extra: true }),
      ];
      for (const frame of badFrames) {
        const caller = yield* worker.query("query", null, null).pipe(Effect.forkChild);
        const session = yield* worker.started;
        const request = yield* worker.takeRequest;
        yield* Queue.offer(session.frames, frame(request.id));
        yield* expectError(Fiber.join(caller), "invalid-output");
        expect(yield* Deferred.isDone(session.stopped)).toBe(true);
      }
      yield* answer(worker);
      expect(worker.launches()).toBe(4);
    }),
  );

  it.effect("closes a worker that sends a reply while no request is pending", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const { session, request } = yield* answer(worker);
      yield* Queue.offer(session.frames, { id: request.id, value: "late" });
      yield* Deferred.await(session.stopped);
      const relaunched = yield* answer(worker);
      expect(relaunched.request.id).toBeGreaterThan(request.id);
      expect(worker.launches()).toBe(2);
    }),
  );

  it.effect("keeps the worker after a cancelled read and drops its late reply", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const { session } = yield* answer(worker);
      const caller = yield* worker.query("query", null, "left").pipe(Effect.forkChild);
      const left = yield* worker.takeRequest;
      yield* Fiber.interrupt(caller);

      const cancelledInLine = yield* worker
        .query("query", null, "never sent")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(cancelledInLine);
      const next = yield* worker
        .query("query", null, "next")
        .pipe(Effect.forkChild({ startImmediately: true }));
      expect(yield* Queue.size(worker.requests)).toBe(0);
      yield* Queue.offer(session.frames, { id: left.id, value: "late" });
      const request = yield* worker.takeRequest;
      expect(request.input).toBe("next");
      yield* Queue.offer(session.frames, { id: request.id, value: "own reply" });
      expect(yield* Fiber.join(next)).toBe("own reply");

      yield* TestClock.adjust("1 minute");
      expect(yield* Deferred.isDone(session.stopped)).toBe(false);
      expect(worker.launches()).toBe(1);
    }),
  );

  it.effect("ends a worker whose cancelled read does not finish in time", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const leave = Effect.gen(function* () {
        const { session } = yield* answer(worker);
        const caller = yield* worker.query("query", null, null).pipe(Effect.forkChild);
        yield* worker.takeRequest;
        yield* Fiber.interrupt(caller);
        return session;
      });
      const waitedFor = yield* leave;
      const next = yield* leave.pipe(Effect.forkChild({ startImmediately: true }));
      expect(worker.launches()).toBe(1);
      yield* TestClock.adjust("500 millis");
      expect(yield* Deferred.isDone(waitedFor.stopped)).toBe(true);

      const unattended = yield* Fiber.join(next);
      yield* TestClock.adjust("500 millis");
      expect(yield* Deferred.isDone(unattended.stopped)).toBe(false);
      yield* TestClock.adjust("2500 millis");
      expect(yield* Deferred.isDone(unattended.stopped)).toBe(true);
      expect(worker.launches()).toBe(2);
    }),
  );

  it.effect("replaces a worker whose cancelled read fails on its output limit", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const { session } = yield* answer(worker);
      const caller = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      yield* worker.takeRequest;
      yield* Fiber.interrupt(caller);
      const next = yield* answer(worker).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Queue.fail(session.frames, new FeatureResourceError({ code: "output-limit" }));
      yield* Fiber.join(next);
      expect(worker.launches()).toBe(2);
    }),
  );

  it.effect.each(["owner close", "another resource", "a query before any answer"] as const)(
    "ends an abandoned read at once on %s",
    (reason) =>
      Effect.gen(function* () {
        const worker = yield* makeWorker();
        const caller = yield* worker.query("query", null, null).pipe(Effect.forkChild);
        const session = yield* worker.started;
        yield* worker.takeRequest;
        yield* Fiber.interrupt(caller);
        yield* reason === "owner close"
          ? Scope.close(worker.owner, Exit.void)
          : answer(worker, reason === "another resource" ? "other" : "query");
        expect(yield* Deferred.isDone(session.stopped)).toBe(true);
      }),
  );

  it.effect("preserves worker failures and reports a clean exit while pending as process", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const failed = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      const failedSession = yield* worker.started;
      yield* worker.takeRequest;
      yield* Queue.fail(failedSession.frames, new FeatureResourceError({ code: "output-limit" }));
      yield* expectError(Fiber.join(failed), "output-limit");

      const exited = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      const exitedSession = yield* worker.started;
      yield* worker.takeRequest;
      yield* Queue.end(exitedSession.frames);
      yield* expectError(Fiber.join(exited), "process");
      yield* answer(worker);
      expect(worker.launches()).toBe(3);
    }),
  );

  it.effect("keeps a valid reply when the worker immediately exits", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const caller = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      const session = yield* worker.started;
      const request = yield* worker.takeRequest;
      yield* Queue.offer(session.frames, { id: request.id, value: "last reply" });
      yield* Queue.end(session.frames);
      expect(yield* Fiber.join(caller)).toBe("last reply");
    }),
  );

  it.effect("replaces the session on resource change and closes it with the owner", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const first = yield* answer(worker);
      const second = yield* answer(worker, "other");
      expect(yield* Deferred.isDone(first.session.stopped)).toBe(true);
      expect(second.session.resourceId).toBe("other");
      const pending = yield* worker.query("other", null, null).pipe(Effect.forkChild);
      yield* worker.takeRequest;
      yield* Scope.close(worker.owner, Exit.void);
      expect(yield* Deferred.isDone(second.session.stopped)).toBe(true);
      yield* expectError(Fiber.join(pending), "process");
      yield* expectError(worker.query("other", null, null), "unavailable");
      expect(worker.launches()).toBe(2);
    }),
  );

  it.effect("closes an idle session using the clock and relaunches", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker({ idleTimeout: "1 minute" });
      const first = yield* answer(worker);
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(first.session.stopped);
      yield* answer(worker);
      expect(worker.launches()).toBe(2);
    }),
  );

  it.effect.each(["exit", "invalid output", "abandonment"] as const)(
    "interrupts the pending checkout read on %s and starts a fresh session",
    (reason) =>
      Effect.gen(function* () {
        const began = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const worker = yield* makeWorker({
          limit: 65_536,
          readFiles: () =>
            Deferred.succeed(began, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(stopped, undefined)),
            ),
        });
        const query = yield* worker.query("query", null, null).pipe(Effect.forkChild);
        const session = yield* worker.started;
        const { id } = yield* worker.takeRequest;
        yield* Queue.offer(session.frames, { id, read: { checkoutFiles: {} } });
        yield* Deferred.await(began);
        if (reason === "abandonment") {
          yield* Fiber.interrupt(query);
          expect(yield* worker.takeRequest).toEqual({ id, cancel: true });
          yield* TestClock.adjust("3 seconds");
        } else if (reason === "invalid output") {
          yield* Queue.offer(session.frames, { id, invalid: true });
          yield* expectError(Fiber.join(query), "invalid-output");
        } else {
          yield* Queue.end(session.frames);
          yield* expectError(Fiber.join(query), "process");
        }
        expect(yield* Deferred.isDone(stopped)).toBe(true);
        expect(worker.owner.state._tag).not.toBe("Closed");
        expect(yield* Queue.size(worker.requests)).toBe(0);
        const next = yield* answer(worker);
        expect(next.request.id).toBeGreaterThan(id);
        expect(worker.launches()).toBe(2);
      }),
  );

  it.effect.each([1024, 1025, 4096])("bounds the encoded checkout page at %i bytes", (limit) =>
    Effect.gen(function* () {
      const name = '界"'.repeat(270);
      const worker = yield* makeWorker({
        limit,
        readFiles: () =>
          Effect.succeed({
            state: "ready",
            kind: "snapshot",
            files: [name],
            gaps: [],
            more: false,
            observedAt: "2026-12-01T00:00:00.000Z",
          }),
      });
      const query = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      const session = yield* worker.started;
      const { id } = yield* worker.takeRequest;
      yield* Queue.offer(session.frames, { id, read: { checkoutFiles: {} } });
      const line = yield* Queue.take(worker.requests);
      expect(new TextEncoder().encode(line).byteLength).toBeLessThanOrEqual(limit);
      expect(JSON.parse(line)).toMatchObject({
        id,
        read: limit === 4096 ? { state: "ready", files: [name] } : { state: "unavailable" },
      });
      yield* Queue.offer(session.frames, { id, value: "done" });
      expect(yield* Fiber.join(query)).toBe("done");
    }),
  );

  it.effect("answers exclusion batches only for the invocation that granted them", () =>
    Effect.gen(function* () {
      let granted = true;
      let reads = 0;
      const worker = yield* makeWorker({
        limit: 4096,
        readFiles: () =>
          Effect.sync(() => {
            granted = false;
            return { state: "rescan" as const };
          }),
      });
      const query = yield* worker
        .query(
          "query",
          null,
          null,
          "/repo",
          undefined,
          ({ paths }) =>
            Effect.sync(() => {
              reads++;
              expect(paths).toEqual(["vendor/lib", "other", "missing"]);
              return {
                state: "ready" as const,
                decisions: ["excluded", "included", "unknown"] as const,
              };
            }),
          Effect.suspend(() =>
            granted ? Effect.void : Effect.fail(new FeatureResourceError({ code: "stale" })),
          ),
        )
        .pipe(Effect.forkChild);
      const session = yield* worker.started;
      const { id } = yield* worker.takeRequest;
      const read = { checkoutExclusions: { paths: ["vendor/lib", "other", "missing"] } };
      yield* Queue.offer(session.frames, { id, read });
      expect(yield* worker.takeRequest).toEqual({
        id,
        read: { state: "ready", decisions: ["excluded", "included", "unknown"] },
      });
      yield* Queue.offer(session.frames, { id, read: { checkoutFiles: {} } });
      expect(yield* worker.takeRequest).toEqual({ id, read: { state: "unavailable" } });
      yield* Queue.offer(session.frames, { id, read });
      expect(yield* worker.takeRequest).toEqual({ id, read: { state: "unavailable" } });
      expect(reads).toBe(1);
      yield* Queue.offer(session.frames, { id, value: true });
      expect(yield* Fiber.join(query)).toBe(true);
      const next = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      yield* Queue.offer(session.frames, { id: (yield* worker.takeRequest).id, read });
      yield* expectError(Fiber.join(next), "invalid-output");
    }),
  );

  it.effect("advertises a bound Git read and rejects a worker-supplied root", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker({ limit: 4096 });
      const reads: Array<unknown> = [];
      const checkoutGit = {
        read: (query: unknown) =>
          Effect.sync(() => {
            reads.push(query);
            return { state: "unavailable" as const };
          }),
        verify: Effect.succeed(true),
      };
      const caller = yield* worker
        .query("query", null, null)
        .pipe(Effect.provideService(CheckoutGit.BoundRead, checkoutGit), Effect.forkChild);
      const session = yield* worker.started;
      const request = yield* worker.takeRequest;
      expect(request).toMatchObject({ checkoutGit: 1 });
      const query = { version: 1, kind: "snapshot" };
      yield* Queue.offer(session.frames, { id: request.id, read: { checkoutGit: query } });
      expect(yield* worker.takeRequest).toEqual({ id: request.id, read: { state: "unavailable" } });
      yield* Queue.offer(session.frames, {
        id: request.id,
        read: { checkoutGit: { ...query, root: "/other-project" } },
      });
      yield* expectError(Fiber.join(caller), "invalid-output");
      expect(reads).toEqual([query]);
    }),
  );

  it.effect("reads files only for the pending request and only from its checkout", () =>
    Effect.gen(function* () {
      const roots: Array<ReadonlyArray<string | null | undefined>> = [];
      const began = yield* Deferred.make<void>();
      const stuck = yield* Deferred.make<void>();
      const worker = yield* makeWorker({
        limit: 65_536,
        readFiles: (worktreePath, repositoryRoot, { since }) =>
          Effect.gen(function* () {
            roots.push([worktreePath, repositoryRoot]);
            if (since === "stuck") {
              yield* Deferred.succeed(began, undefined);
              return yield* Effect.never.pipe(Effect.ensuring(Deferred.succeed(stuck, undefined)));
            }
            return { state: "rescan" as const };
          }),
      });
      const read = (id: number, since?: string) => ({
        id,
        read: { checkoutFiles: since === undefined ? {} : { since } },
      });
      const first = yield* worker.query("query", "/one", null, "/repo").pipe(Effect.forkChild);
      const session = yield* worker.started;
      const request = yield* worker.takeRequest;
      yield* Queue.offer(session.frames, read(request.id, "revision"));
      expect(yield* worker.takeRequest).toEqual({ id: request.id, read: { state: "rescan" } });
      // The worker may stop waiting for a read. Its answer ends the read and keeps the process.
      yield* Queue.offer(session.frames, read(request.id, "stuck"));
      yield* Deferred.await(began);
      yield* Queue.offer(session.frames, { id: request.id, value: "done" });
      expect(yield* Fiber.join(first)).toBe("done");
      yield* Deferred.await(stuck);

      const second = yield* worker.query("query", "/two", null).pipe(Effect.forkChild);
      const next = yield* worker.takeRequest;
      yield* Queue.offer(session.frames, read(next.id));
      yield* worker.takeRequest;
      expect(roots).toEqual([
        ["/one", "/repo"],
        ["/one", "/repo"],
        ["/two", undefined],
      ]);
      // A read under an earlier request's ID could reach another checkout.
      yield* Queue.offer(session.frames, read(request.id));
      yield* expectError(Fiber.join(second), "invalid-output");
      expect(roots).toHaveLength(3);
    }),
  );

  it.effect("tells a query-v2 worker which read to cancel and accepts its next request", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker({ readFiles: () => Effect.succeed({ state: "rescan" }) });
      const { session } = yield* answer(worker);
      const caller = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      const { id } = yield* worker.takeRequest;
      yield* Fiber.interrupt(caller);
      expect(yield* worker.takeRequest).toEqual({ id, cancel: true });
      yield* Queue.offer(session.frames, { id, value: null });
      const next = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      const request = yield* worker.takeRequest;
      expect(request.id).not.toBe(id);
      yield* Queue.offer(session.frames, { id: request.id, value: "fresh" });
      expect(yield* Fiber.join(next)).toBe("fresh");
      expect(worker.launches()).toBe(1);
    }),
  );

  it.effect("streams one batch in bounded frames and accounts for exact bytes in file order", () =>
    Effect.gen(function* () {
      const limit = 8192;
      const worker = yield* makeWorker({ limit });
      const first = Buffer.from([0xef, 0xbb, 0xbf, 0xff]);
      const second = Buffer.alloc(13_000, 0xa7);
      const version = "a".repeat(64);
      const sha256 = "b".repeat(64);
      const metadata = { state: "read" as const, version, sha256 };
      const total = first.length + second.length;
      const checkoutBytes = { files: [{ path: "one" }, { path: "two" }], maxBytes: total };
      const query = yield* worker
        .query("query", null, null, undefined, {
          verify: Effect.void,
          read: () =>
            Effect.succeed([
              { ...metadata, size: first.length, bytes: first },
              { ...metadata, size: second.length, bytes: second },
            ]),
        })
        .pipe(Effect.forkChild);
      const session = yield* worker.started;
      const { id } = yield* worker.takeRequest;
      yield* Queue.offer(session.frames, { id, read: { checkoutBytes } });
      const chunks: Buffer[] = [];
      // A payload of 13 KB requires three frames at this input limit.
      for (let index = 0; index < 3; index++) {
        const line = yield* Queue.take(worker.requests);
        expect(Buffer.byteLength(line)).toBeLessThanOrEqual(limit);
        const frame = JSON.parse(line);
        expect(frame.id).toBe(id);
        chunks.push(Buffer.from(frame.read.checkoutBytes.data, "base64"));
      }
      expect(Buffer.concat(chunks)).toEqual(Buffer.concat([first, second]));
      expect(yield* worker.takeRequest).toEqual({
        id,
        read: {
          checkoutBytes: {
            state: "ready",
            results: [
              { ...metadata, size: first.length },
              { ...metadata, size: second.length },
            ],
          },
        },
      });
      yield* Queue.offer(session.frames, { id, value: "done" });
      expect(yield* Fiber.join(query)).toBe("done");
    }),
  );

  it.effect("withholds a later byte batch if the checkout was revoked before or while it ran", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker({ limit: 8192 });
      const began = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let granted = true;
      let batches = 0;
      const query = yield* worker
        .query("query", null, null, undefined, {
          verify: Effect.suspend(() =>
            granted ? Effect.void : Effect.fail(new FeatureResourceError({ code: "stale" })),
          ),
          read: () =>
            Effect.gen(function* () {
              if (++batches === 2) {
                yield* Deferred.succeed(began, undefined);
                yield* Deferred.await(resume);
              }
              return [
                {
                  state: "read" as const,
                  size: 1,
                  bytes: Buffer.from([0xff]),
                  version: "a".repeat(64),
                  sha256: "b".repeat(64),
                },
              ];
            }),
        })
        .pipe(Effect.forkChild);
      const session = yield* worker.started;
      const { id } = yield* worker.takeRequest;
      const read = { checkoutBytes: { files: [{ path: "source.ts" }], maxBytes: 1 } };
      yield* Queue.offer(session.frames, { id, read });
      expect(yield* worker.takeRequest).toMatchObject({
        read: { checkoutBytes: { data: "/w==" } },
      });
      expect(yield* worker.takeRequest).toMatchObject({
        read: { checkoutBytes: { state: "ready" } },
      });
      yield* Queue.offer(session.frames, { id, read });
      yield* Deferred.await(began);
      granted = false;
      yield* Deferred.succeed(resume, undefined);
      const denied = { id, read: { checkoutBytes: { state: "denied" } } };
      expect(yield* worker.takeRequest).toEqual(denied);
      // The proof that failed serves no later read, which then does not start.
      yield* Queue.offer(session.frames, { id, read });
      expect(yield* worker.takeRequest).toEqual(denied);
      expect(batches).toBe(2);
      yield* Queue.offer(session.frames, { id, value: null });
      expect(yield* Fiber.join(query)).toBeNull();
    }),
  );

  it.effect("streams a search only where it was offered and withholds it after a revocation", () =>
    Effect.gen(function* () {
      const limit = 8192;
      const worker = yield* makeWorker({ limit });
      const paths = Array.from({ length: 300 }, (_, index) => `src/${index}/${"é".repeat(30)}.ts`);
      const files = {
        verify: Effect.suspend(() =>
          granted ? Effect.void : Effect.fail(new FeatureResourceError({ code: "stale" })),
        ),
        read: () => Effect.succeed([]),
      };
      let granted = true;
      let revoke = false;
      const search = () =>
        Effect.sync(() => {
          granted = !revoke;
          return { found: new Map(paths.map((path) => [path, [0]])), unsearched: ["edited.ts"] };
        });
      const read = { checkoutSearch: { terms: [["name"]] } };
      const query = yield* worker
        .query("query", null, null, undefined, { ...files, search })
        .pipe(Effect.forkChild);
      const session = yield* worker.started;
      const request = yield* worker.takeRequest;
      expect(request).toMatchObject({ checkoutSearch: 1 });
      yield* Queue.offer(session.frames, { id: request.id, read });
      const frames: Array<Record<string, unknown>> = [];
      while (frames.at(-1)?.state === undefined) {
        const line = yield* Queue.take(worker.requests);
        expect(Buffer.byteLength(line)).toBeLessThanOrEqual(limit);
        frames.push(JSON.parse(line).read.checkoutSearch);
      }
      expect(frames.flatMap(({ found }) => found ?? [])).toEqual(
        paths.map((path) => ({ path, terms: [0] })),
      );
      expect(frames.slice(-2)).toEqual([{ unsearched: ["edited.ts"] }, { state: "ready" }]);

      revoke = true;
      yield* Queue.offer(session.frames, { id: request.id, read });
      expect(yield* worker.takeRequest).toEqual({
        id: request.id,
        read: { checkoutSearch: { state: "denied" } },
      });
      yield* Queue.offer(session.frames, { id: request.id, value: null });
      yield* Fiber.join(query);

      granted = true;
      const older = yield* worker
        .query("query", null, null, undefined, files)
        .pipe(Effect.forkChild);
      const { id, ...rest } = yield* worker.takeRequest;
      expect(rest).toEqual({ worktreePath: null, input: null });
      yield* Queue.offer(session.frames, { id, read });
      yield* expectError(Fiber.join(older), "invalid-output");
    }),
  );

  it.effect("interrupts an active byte batch and drops its output", () =>
    Effect.gen(function* () {
      const began = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const worker = yield* makeWorker({ limit: 8192 });
      const query = yield* worker
        .query("query", null, null, undefined, {
          verify: Effect.void,
          read: () =>
            Deferred.succeed(began, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(stopped, undefined)),
            ),
        })
        .pipe(Effect.forkChild);
      const session = yield* worker.started;
      const { id } = yield* worker.takeRequest;
      yield* Queue.offer(session.frames, {
        id,
        read: {
          checkoutBytes: { files: [{ path: "source.ts" }, { path: "second.ts" }], maxBytes: 99 },
        },
      });
      yield* Deferred.await(began);
      yield* Fiber.interrupt(query);
      expect(yield* worker.takeRequest).toEqual({ id, cancel: true });
      expect(yield* Deferred.isDone(stopped)).toBe(true);
      expect(yield* Queue.size(worker.requests)).toBe(0);
      yield* Queue.offer(session.frames, { id, value: null });
    }),
  );

  it.effect("ends a query-v1 worker that reads files", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker({ limit: 65_536 });
      const caller = yield* worker.query("query", null, null).pipe(Effect.forkChild);
      const session = yield* worker.started;
      const request = yield* worker.takeRequest;
      yield* Queue.offer(session.frames, { id: request.id, read: { checkoutFiles: {} } });
      yield* expectError(Fiber.join(caller), "invalid-output");
    }),
  );
});

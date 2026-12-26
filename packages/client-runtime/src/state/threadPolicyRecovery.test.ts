import { describe, expect, it } from "effect-rstest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  ThreadPolicyOperationError,
  ThreadPolicyRefusal,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
  type ThreadPolicyRecoveryResult,
} from "@t3tools/contracts/threadPolicy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as EnvironmentRegistry from "../connection/registry.ts";

import {
  makeThreadPolicyRecoveryStore,
  ThreadPolicyRecoveryStorageError,
  ThreadPolicyRecoveryStore,
} from "../platform/threadPolicyRecoveryStore.ts";
import { createThreadPolicyRecovery } from "./threadPolicyRecovery.ts";

const ENVIRONMENT_ID = EnvironmentId.make("remote");
const THREAD_ID = ThreadId.make("thread");
const PROJECT_ID = ProjectId.make("project");

const committed = (request: ThreadPolicyRebindRequest): ThreadPolicyRebindResult => ({
  status: "committed",
  commandId: request.commandId,
  binding: { ...BUILTIN_CHAT_POLICY_BINDING, revision: request.expectedBindingRevision + 1 },
  sequence: 3,
  replayed: false,
});

const makeHarness = Effect.fn("ThreadPolicyRecovery.makeHarness")(function* (options?: {
  /** Shared between harnesses to stand in for a reload. */
  readonly storage?: { value: string | null };
  readonly randomSeed?: number;
  readonly send?: (
    request: ThreadPolicyRebindRequest,
  ) => Effect.Effect<
    ThreadPolicyRebindResult,
    ThreadPolicyOperationError | ThreadPolicyRecoveryStorageError
  >;
  readonly lookup?: (
    request: ThreadPolicyRebindRequest,
  ) => Effect.Effect<
    ThreadPolicyRecoveryResult,
    ThreadPolicyOperationError | ThreadPolicyRecoveryStorageError
  >;
}) {
  const storage = options?.storage ?? { value: null };
  const store = makeThreadPolicyRecoveryStore((next) =>
    Effect.sync(() => {
      storage.value = next(storage.value) ?? storage.value;
    }),
  );
  let randomCalls = options?.randomSeed ?? 0;
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(++randomCalls % 256)),
      ),
      Layer.succeed(ThreadPolicyRecoveryStore, store),
      // No environment is ever followed here, so no session generation ever changes.
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        {} as EnvironmentRegistry.EnvironmentRegistry["Service"],
      ),
    ),
  );
  const sent: ThreadPolicyRebindRequest[] = [];
  const lookedUp: ThreadPolicyRebindRequest[] = [];
  const lookup =
    options?.lookup === undefined
      ? {}
      : {
          lookup: (_registry: AtomRegistry.AtomRegistry, request: ThreadPolicyRebindRequest) =>
            Effect.suspend(() => {
              lookedUp.push(request);
              return options.lookup!(request);
            }),
        };
  const recovery = createThreadPolicyRecovery({
    runtime,
    send: (_registry, request) =>
      Effect.suspend(() => {
        sent.push(request);
        return options?.send?.(request) ?? Effect.succeed(committed(request));
      }),
    ...lookup,
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { registry, recovery, sent, lookedUp, store };
});

const input = (expectedBindingRevision = 1) => ({
  environmentId: ENVIRONMENT_ID,
  threadId: THREAD_ID,
  projectId: PROJECT_ID,
  expectedBindingRevision,
});

describe("thread policy recovery", () => {
  it.effect("recovers the persisted rebind before the new client reads its pending state", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const socketClosed = new Error("socket closed before the reply");
      const first = yield* makeHarness({
        storage,
        send: (request) =>
          Effect.gen(function* () {
            const persisted = yield* ThreadPolicyRecoveryStore.pipe(
              Effect.flatMap((store) => store.update((stored) => stored)),
            );
            expect(persisted).toEqual([request]);
            return yield* Effect.die(socketClosed);
          }),
      });
      const lost = yield* Effect.exit(first.recovery.recover.run(first.registry, input()));
      if (Exit.isSuccess(lost)) throw new Error("Expected the reply to be lost");
      expect(Cause.squash(lost.cause)).toBe(socketClosed);
      expect(first.sent).toHaveLength(1);
      expect(first.sent[0]).toMatchObject({
        scope: { environmentId: "remote", projectId: "project", threadId: "thread" },
        expectedBindingRevision: 1,
        selection: {
          kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
          configVersion: 1,
          config: {},
        },
      });
      expect(yield* first.store.update((stored) => stored)).toEqual(first.sent);

      const second = yield* makeHarness({ storage, randomSeed: 20 });
      const outcome = yield* second.recovery.recover.run(second.registry, input(99));
      expect(outcome.status).toBe("committed");
      expect(second.sent).toEqual(first.sent);
      expect(yield* second.store.update((stored) => stored)).toEqual([]);
    }),
  );

  it.effect("lets a user retry a definite refusal with the latest revision", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        send: (request) =>
          request.expectedBindingRevision === 1
            ? Effect.fail(
                new ThreadPolicyOperationError({
                  code: "refused",
                  refusal: new ThreadPolicyRefusal({
                    threadId: THREAD_ID,
                    reason: "stale-binding",
                  }),
                }),
              )
            : Effect.succeed(committed(request)),
      });
      const refusal = yield* Effect.flip(h.recovery.recover.run(h.registry, input()));
      expect(refusal).toMatchObject({ code: "refused", refusal: { reason: "stale-binding" } });
      expect(yield* h.store.update((stored) => stored)).toEqual([]);
      const retry = yield* h.recovery.recover.run(h.registry, input(2));
      expect(retry.status).toBe("committed");
      expect(h.sent.map((request) => request.expectedBindingRevision)).toEqual([1, 2]);
      expect(h.sent[1]?.commandId).not.toBe(h.sent[0]?.commandId);
    }),
  );

  it.effect("a reconnect settles a pending reset by its receipt without resending it", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const socketClosed = new Error("socket closed before the reply");
      const first = yield* makeHarness({
        storage,
        send: () => Effect.die(socketClosed),
      });
      yield* Effect.exit(first.recovery.recover.run(first.registry, input()));
      expect(yield* first.store.update((stored) => stored)).toHaveLength(1);

      const second = yield* makeHarness({
        storage,
        randomSeed: 20,
        lookup: (request) =>
          Effect.succeed({
            status: "committed",
            commandId: request.commandId,
            binding: { ...BUILTIN_CHAT_POLICY_BINDING, revision: 2 },
            sequence: 7,
          }),
      });
      const pending = second.recovery.pendingAtom({
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
      });
      // Mounting the pending state is what a shown notice does; the reconnect runs under it.
      const unmount = second.registry.mount(pending);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));
      yield* Effect.yieldNow;
      expect(second.lookedUp).toEqual(first.sent);
      expect(second.sent).toEqual([]);
      expect(second.registry.get(pending)).toBeNull();
      expect(yield* second.store.update((stored) => stored)).toEqual([]);
    }),
  );

  it.effect("a reconnect keeps a pending reset whose receipt is still missing", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const first = yield* makeHarness({
        storage,
        send: () => Effect.die(new Error("socket closed before the reply")),
      });
      yield* Effect.exit(first.recovery.recover.run(first.registry, input()));
      const second = yield* makeHarness({
        storage,
        randomSeed: 20,
        lookup: (request) => Effect.succeed({ status: "missing", commandId: request.commandId }),
      });
      const pending = second.recovery.pendingAtom({
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
      });
      const unmount = second.registry.mount(pending);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));
      yield* Effect.yieldNow;
      expect(second.lookedUp).toEqual(first.sent);
      expect(second.sent).toEqual([]);
      expect(second.registry.get(pending)).toEqual(first.sent[0]);
      expect(yield* second.store.update((stored) => stored)).toEqual(first.sent);
    }),
  );

  it.effect("keeps a lost reset after a forbidden retry until its rejection is confirmed", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const first = yield* makeHarness({
        storage,
        send: () => Effect.fail(new ThreadPolicyOperationError({ code: "unavailable" })),
      });
      yield* Effect.flip(first.recovery.recover.run(first.registry, input()));
      const next = yield* makeHarness({
        storage,
        randomSeed: 20,
        send: () => Effect.fail(new ThreadPolicyOperationError({ code: "forbidden" })),
      });
      yield* Effect.flip(next.recovery.recover.run(next.registry, input(2)));
      expect(next.sent).toEqual(first.sent);
      expect(yield* next.store.update((stored) => stored)).toEqual(first.sent);
      const confirmed = yield* makeHarness({
        storage,
        lookup: (request) => Effect.succeed({ status: "rejected", commandId: request.commandId }),
      });
      yield* confirmed.recovery.settleOnReconnect.run(confirmed.registry, {
        environmentId: ENVIRONMENT_ID,
      });
      expect(confirmed.sent).toEqual([]);
      expect(yield* confirmed.store.update((stored) => stored)).toEqual([]);
    }),
  );

  it.effect.each(["send", "reconnect"] as const)(
    "ignores a mismatched reset receipt on %s",
    (phase) =>
      Effect.gen(function* () {
        const wrongId = (request: ThreadPolicyRebindRequest) =>
          Effect.succeed({ ...committed(request), commandId: CommandId.make("other") });
        const h = yield* makeHarness({
          send:
            phase === "send"
              ? wrongId
              : () => Effect.fail(new ThreadPolicyOperationError({ code: "unavailable" })),
          lookup: wrongId,
        });
        const result = yield* Effect.exit(h.recovery.recover.run(h.registry, input()));
        expect(Exit.isFailure(result)).toBe(true);
        expect(yield* h.store.update((stored) => stored)).toEqual(h.sent);
        yield* h.recovery.settleOnReconnect.run(h.registry, { environmentId: ENVIRONMENT_ID });
        expect(h.lookedUp).toEqual(h.sent);
        expect(yield* h.store.update((stored) => stored)).toEqual(h.sent);
      }),
  );

  it.effect("never resends a persisted reset from another project", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        send: () => Effect.fail(new ThreadPolicyOperationError({ code: "unavailable" })),
      });
      yield* Effect.flip(h.recovery.recover.run(h.registry, input()));
      const rejected = yield* Effect.flip(
        h.recovery.recover.run(h.registry, {
          ...input(),
          projectId: ProjectId.make("another"),
        }),
      );
      expect(rejected).toMatchObject({ code: "invalid-scope" });
      expect(h.sent).toHaveLength(1);
      expect(yield* h.store.update((stored) => stored)).toEqual(h.sent);
    }),
  );

  it.effect("a reconnect with nothing pending makes no request", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.recovery.settleOnReconnect.run(h.registry, { environmentId: ENVIRONMENT_ID });
      expect(h.lookedUp).toEqual([]);
      expect(h.sent).toEqual([]);
    }),
  );
});

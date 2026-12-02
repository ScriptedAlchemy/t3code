import { describe, expect, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  EnvironmentId,
  ProjectId,
  ThreadId,
  ThreadPolicyOperationError,
  ThreadPolicyRefusal,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Atom, AtomRegistry } from "effect/reactivity";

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
    ),
  );
  const sent: ThreadPolicyRebindRequest[] = [];
  const recovery = createThreadPolicyRecovery({
    runtime,
    send: (_registry, request) =>
      Effect.suspend(() => {
        sent.push(request);
        return options?.send?.(request) ?? Effect.succeed(committed(request));
      }),
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { registry, recovery, sent, store };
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
});

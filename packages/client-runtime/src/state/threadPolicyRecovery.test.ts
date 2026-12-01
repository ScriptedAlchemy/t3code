import { describe, expect, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  EnvironmentId,
  ProjectId,
  ThreadId,
  ThreadPolicyRefusal,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
} from "@t3tools/contracts";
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
  readonly send?: (
    request: ThreadPolicyRebindRequest,
  ) => Effect.Effect<
    ThreadPolicyRebindResult,
    ThreadPolicyRefusal | ThreadPolicyRecoveryStorageError
  >;
  readonly onCommitted?: () => Effect.Effect<void>;
}) {
  const storage = options?.storage ?? { value: null };
  const store = makeThreadPolicyRecoveryStore((next) =>
    Effect.sync(() => {
      storage.value = next(storage.value) ?? storage.value;
    }),
  );
  let randomCalls = 0;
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
    ...(options?.onCommitted === undefined ? {} : { onCommitted: options.onCommitted }),
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { registry, recovery, sent, storage };
});

const input = (expectedBindingRevision = 1) => ({
  environmentId: ENVIRONMENT_ID,
  threadId: THREAD_ID,
  projectId: PROJECT_ID,
  expectedBindingRevision,
});

describe("thread policy recovery", () => {
  it.effect("persists the rebind before sending it and clears it once committed", () =>
    Effect.gen(function* () {
      let persistedBeforeSend: ReadonlyArray<ThreadPolicyRebindRequest> | undefined;
      const h = yield* makeHarness({
        send: (request) =>
          Effect.gen(function* () {
            persistedBeforeSend = yield* ThreadPolicyRecoveryStore.pipe(
              Effect.flatMap((store) => store.update((stored) => stored)),
            );
            return committed(request);
          }),
      });
      const pending = h.recovery.pendingAtom({
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
      });
      h.registry.mount(pending);
      expect(h.registry.get(pending)).toBeNull();

      const outcome = yield* h.recovery.recover.run(h.registry, input());
      expect(outcome.status).toBe("committed");
      expect(persistedBeforeSend).toHaveLength(1);
      expect(h.registry.get(pending)).toBeNull();
      expect(JSON.parse(h.storage.value ?? "{}").entries).toEqual([]);
    }),
  );

  it.effect("keeps the request stored when the reply is lost and retries the same command id", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const first = yield* makeHarness({
        storage,
        send: () => Effect.die(new Error("socket closed before the reply")),
      });
      const lost = yield* Effect.exit(first.recovery.recover.run(first.registry, input()));
      expect(Exit.isFailure(lost)).toBe(true);
      const stored = JSON.parse(storage.value ?? "{}").entries as ThreadPolicyRebindRequest[];
      expect(stored).toHaveLength(1);
      expect(stored[0]?.selection).toEqual({
        kind: BUILTIN_CHAT_POLICY_BINDING.kind,
        configVersion: BUILTIN_CHAT_POLICY_BINDING.configVersion,
        config: BUILTIN_CHAT_POLICY_BINDING.config,
      });

      // A reload builds a fresh client from the same storage.
      const second = yield* makeHarness({ storage });
      const pending = second.recovery.pendingAtom({
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
      });
      second.registry.mount(pending);
      expect(second.registry.get(pending)?.commandId).toBe(stored[0]?.commandId);
      const outcome = yield* second.recovery.recover.run(second.registry, input(99));
      expect(outcome.status).toBe("committed");
      expect(second.sent.map((request) => request.commandId)).toEqual([stored[0]?.commandId]);
      expect(JSON.parse(storage.value ?? "{}").entries).toEqual([]);
    }),
  );

  it.effect("notifies the owner once a rebind commits, so a cached policy read can refresh", () =>
    Effect.gen(function* () {
      let committedCount = 0;
      const h = yield* makeHarness({
        onCommitted: () => Effect.sync(() => void committedCount++),
      });
      const outcome = yield* h.recovery.recover.run(h.registry, input());
      expect(outcome.status).toBe("committed");
      expect(committedCount).toBe(1);
    }),
  );

  it.effect("clears the request when the server refuses it, so the user can retry", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        send: () =>
          Effect.fail(new ThreadPolicyRefusal({ threadId: THREAD_ID, reason: "stale-binding" })),
      });
      const outcome = yield* h.recovery.recover.run(h.registry, input());
      expect(outcome).toEqual({ status: "rejected", reason: "stale-binding" });
      expect(JSON.parse(h.storage.value ?? "{}").entries).toEqual([]);
    }),
  );
});

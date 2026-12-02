import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  ThreadPolicyOperationError,
  type ThreadPolicySelection,
  type EnvironmentId,
  type ThreadId,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
  type ThreadPolicyRecoveryResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  ThreadPolicyRecoveryStorageError,
  ThreadPolicyRecoveryStore,
} from "../platform/threadPolicyRecoveryStore.ts";
import {
  environmentSessionGenerationAtom,
  provideAtomRuntime,
  type AtomCommand,
} from "./runtime.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";

type PendingRebinds = ReadonlyArray<ThreadPolicyRebindRequest>;

export interface ThreadPolicyRecoveryInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ThreadPolicyRebindRequest["scope"]["projectId"];
  /** The revision the client last saw; a stale value is refused and the thread re-read. */
  readonly expectedBindingRevision: number;
}

const CHAT_SELECTION: ThreadPolicySelection = {
  kind: BUILTIN_CHAT_POLICY_BINDING.kind,
  configVersion: BUILTIN_CHAT_POLICY_BINDING.configVersion,
  config: BUILTIN_CHAT_POLICY_BINDING.config,
};

const sameEntries = (a: PendingRebinds, b: PendingRebinds) =>
  a.length === b.length && a.every((entry, index) => entry.commandId === b[index]!.commandId);

const sameThread = (
  entry: ThreadPolicyRebindRequest,
  environmentId: EnvironmentId,
  threadId: ThreadId,
) => entry.scope.environmentId === environmentId && entry.scope.threadId === threadId;

/**
 * Rebinds a thread to the built-in chat policy so it can send again when its own policy
 * cannot be resolved. The request is persisted before it is sent and removed once its
 * outcome is known, so a lost reply followed by a reload retries the same command id and
 * the server replays its receipt instead of applying a second change.
 */
export function createThreadPolicyRecovery<R, E, SendError>(input: {
  readonly runtime: Atom.AtomRuntime<
    SecureRandom.SecureRandom | EnvironmentRegistry.EnvironmentRegistry | R,
    E
  >;
  /** Sends the rebind under its command id, which the server answers only once. */
  readonly send: (
    registry: AtomRegistry.AtomRegistry,
    request: ThreadPolicyRebindRequest,
  ) => Effect.Effect<ThreadPolicyRebindResult, SendError>;
  /** Reads a pending request's receipt without resending it. */
  readonly lookup?: (
    registry: AtomRegistry.AtomRegistry,
    request: ThreadPolicyRebindRequest,
  ) => Effect.Effect<ThreadPolicyRecoveryResult, SendError>;
  readonly onSettled?: (
    registry: AtomRegistry.AtomRegistry,
    request: ThreadPolicyRebindRequest,
  ) => Effect.Effect<void>;
}) {
  const entriesAtom = Atom.make<PendingRebinds>([]).pipe(Atom.keepAlive);
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = Semaphore.makeUnsafe(1);
  const update = Effect.fn("ThreadPolicyRecovery.update")(function* (
    registry: AtomRegistry.AtomRegistry,
    change: (stored: PendingRebinds) => PendingRebinds,
  ) {
    const store = yield* ThreadPolicyRecoveryStore;
    return yield* store.update(change).pipe(
      Effect.tap((entries) =>
        Effect.sync(() => {
          if (!sameEntries(registry.get(entriesAtom), entries)) {
            registry.set(entriesAtom, entries);
          }
        }),
      ),
      order.withPermit,
    );
  });
  const read = (registry: AtomRegistry.AtomRegistry) => update(registry, (stored) => stored);
  const forget = (registry: AtomRegistry.AtomRegistry, commandId: CommandId) =>
    update(registry, (stored) =>
      stored.some((entry) => entry.commandId === commandId)
        ? stored.filter((entry) => entry.commandId !== commandId)
        : stored,
    ).pipe(provideAtomRuntime(registry, input.runtime), Effect.ignore);

  const recover: AtomCommand<
    ThreadPolicyRecoveryInput,
    ThreadPolicyRebindResult,
    SendError | ThreadPolicyRecoveryStorageError | E
  > = {
    label: "environment-data:commands:thread:recover-policy",
    run: Effect.fn("ThreadPolicyRecovery.recover")(
      function* (registry: AtomRegistry.AtomRegistry, target: ThreadPolicyRecoveryInput) {
        const random = yield* SecureRandom.SecureRandom;
        const candidate: ThreadPolicyRebindRequest = {
          scope: {
            environmentId: target.environmentId,
            projectId: target.projectId,
            threadId: target.threadId,
          },
          commandId: CommandId.make(yield* random.uuidV4()),
          expectedBindingRevision: target.expectedBindingRevision,
          selection: CHAT_SELECTION,
        };
        const findPending = (stored: PendingRebinds) =>
          stored.find((entry) => sameThread(entry, target.environmentId, target.threadId));
        const pending = yield* update(registry, (stored) =>
          findPending(stored) === undefined ? [...stored, candidate] : stored,
        );
        const request = findPending(pending) ?? candidate;
        const sent = yield* Effect.exit(input.send(registry, request));
        if (Exit.isSuccess(sent) || isDefiniteRebindFailure(sent.cause)) {
          yield* forget(registry, request.commandId);
          yield* input.onSettled?.(registry, request) ?? Effect.void;
        }
        return Exit.isSuccess(sent) ? sent.value : yield* Effect.failCause(sent.cause);
      },
      (effect, registry) => effect.pipe(provideAtomRuntime(registry, input.runtime)),
    ),
  };

  /**
   * A reconnect asks the server for each pending receipt without resending the change, so a
   * reset that committed while the reply was lost clears its notice on its own.
   */
  const settleOnReconnect: AtomCommand<
    { readonly environmentId: EnvironmentId },
    void,
    SendError | ThreadPolicyRecoveryStorageError | E
  > = {
    label: "environment-data:commands:thread:settle-policy-on-reconnect",
    run: Effect.fn("ThreadPolicyRecovery.settleOnReconnect")(
      function* (registry: AtomRegistry.AtomRegistry, target) {
        if (input.lookup === undefined) return;
        const stored = yield* update(registry, (entries) => entries);
        for (const request of stored.filter(
          (entry) => entry.scope.environmentId === target.environmentId,
        )) {
          const receipt = yield* Effect.exit(input.lookup(registry, request));
          if (Exit.isSuccess(receipt) && receipt.value.status !== "missing") {
            yield* forget(registry, request.commandId);
            yield* input.onSettled?.(registry, request) ?? Effect.void;
          }
        }
      },
      (effect, registry) => effect.pipe(provideAtomRuntime(registry, input.runtime)),
    ),
  };

  // Each established session is one reconnect. Reading a thread's pending state mounts this,
  // so the notice clears itself when the lost reset had already committed.
  const reconnectAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime.atom((get) => {
      get(environmentSessionGenerationAtom(input.runtime, environmentId));
      return settleOnReconnect.run(get.registry, { environmentId });
    }),
  );
  const environmentEntriesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      get.mount(input.runtime.atom(() => read(get.registry).pipe(Effect.asVoid)));
      get.mount(reconnectAtom(environmentId));
      return get(entriesAtom).filter((entry) => entry.scope.environmentId === environmentId);
    }),
  );
  /** The rebind a thread still owes a receipt for, or null. */
  const pendingAtom = Atom.family(
    (target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) =>
      Atom.make(
        (get) =>
          get(environmentEntriesAtom(target.environmentId)).find((entry) =>
            sameThread(entry, target.environmentId, target.threadId),
          ) ?? null,
      ),
  );

  return { pendingAtom, recover, settleOnReconnect };
}

const isOperationError = Schema.is(ThreadPolicyOperationError);
const isDefiniteRebindFailure = (cause: Cause.Cause<unknown>) =>
  Option.exists(
    Cause.findErrorOption(cause),
    (error) => isOperationError(error) && error.code !== "unavailable" && error.code !== "internal",
  );

import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  ThreadPolicyRefusal,
  type ThreadPolicySelection,
  type EnvironmentId,
  type ThreadId,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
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
import { provideAtomRuntime, type AtomCommand } from "./runtime.ts";

type PendingRebinds = ReadonlyArray<ThreadPolicyRebindRequest>;

export interface ThreadPolicyRecoveryInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ThreadPolicyRebindRequest["scope"]["projectId"];
  /** The revision the client last saw; a stale value is refused and the thread re-read. */
  readonly expectedBindingRevision: number;
}

export type ThreadPolicyRecoveryOutcome =
  | { readonly status: "committed"; readonly result: ThreadPolicyRebindResult }
  /** The server never accepted the command, so nothing is pending and the user may retry. */
  | { readonly status: "rejected"; readonly reason: string };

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
  readonly runtime: Atom.AtomRuntime<SecureRandom.SecureRandom | R, E>;
  /** Sends the rebind under its command id, which the server answers only once. */
  readonly send: (
    registry: AtomRegistry.AtomRegistry,
    request: ThreadPolicyRebindRequest,
  ) => Effect.Effect<ThreadPolicyRebindResult, SendError>;
  /** Runs after a committed rebind, so a cached policy read does not keep showing the old binding. */
  readonly onCommitted?: (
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

  const environmentEntriesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      get.mount(input.runtime.atom(() => read(get.registry).pipe(Effect.asVoid)));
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

  const recover: AtomCommand<
    ThreadPolicyRecoveryInput,
    ThreadPolicyRecoveryOutcome,
    SendError | ThreadPolicyRecoveryStorageError | E
  > = {
    label: "environment-data:commands:thread:recover-policy",
    run: (registry, target) =>
      Effect.suspend(() => {
        const existing = registry
          .get(entriesAtom)
          .find((entry) => sameThread(entry, target.environmentId, target.threadId));
        return Effect.gen(function* () {
          // A reload after a lost reply reuses the stored command id so the server replays
          // its receipt; only a thread with nothing pending gets a new command.
          const request: ThreadPolicyRebindRequest =
            existing ??
            (yield* Effect.gen(function* () {
              const random = yield* SecureRandom.SecureRandom;
              return {
                scope: {
                  environmentId: target.environmentId,
                  projectId: target.projectId,
                  threadId: target.threadId,
                },
                commandId: CommandId.make(yield* random.uuidV4()),
                expectedBindingRevision: target.expectedBindingRevision,
                selection: CHAT_SELECTION,
              };
            }));
          if (existing === undefined) yield* update(registry, (stored) => [...stored, request]);
          const sent = yield* Effect.exit(input.send(registry, request));
          if (Exit.isSuccess(sent)) {
            yield* forget(registry, request.commandId);
            if (input.onCommitted !== undefined) yield* input.onCommitted(registry, request);
            return { status: "committed", result: sent.value } as const;
          }
          // A refusal names the command, so the server never accepted it and nothing is owed.
          const refusal = policyRefusal(sent.cause);
          if (refusal !== undefined) {
            yield* forget(registry, request.commandId);
            return { status: "rejected", reason: refusal } as const;
          }
          // The reply was lost: the request stays stored for the next attempt.
          return yield* Effect.failCause(sent.cause);
        }).pipe(provideAtomRuntime(registry, input.runtime));
      }),
  };

  return { pendingAtom, recover };
}

const isRefusal = Schema.is(ThreadPolicyRefusal);
const policyRefusal = (cause: Cause.Cause<unknown>) =>
  Option.getOrUndefined(
    Cause.findErrorOption(cause).pipe(
      Option.filter(isRefusal),
      Option.map((error) => error.reason),
    ),
  );

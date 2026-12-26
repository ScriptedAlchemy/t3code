import { ThreadPolicyRebindRequest } from "@t3tools/contracts/threadPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const Stored = Schema.fromJsonString(
  Schema.Struct({ entries: Schema.Array(ThreadPolicyRebindRequest) }),
);
const decodeStored = Schema.decodeUnknownExit(Stored);
const encodeStored = Schema.encodeSync(Stored);

export class ThreadPolicyRecoveryStorageError extends Schema.TaggedError<ThreadPolicyRecoveryStorageError>()(
  "ThreadPolicyRecoveryStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the pending policy change for later recovery.";
  }
}

/**
 * A rebind whose reply was lost, kept before it is sent so a reload can recover its receipt
 * with the same command id. Kept apart from the environment cache so clearing the cache does
 * not drop it; removing the environment does.
 */
export interface ThreadPolicyRecoveryStoreShape {
  /** Stores `change(stored)` in one step and returns it. Returning `stored` itself only reads. */
  readonly update: (
    change: (
      stored: ReadonlyArray<ThreadPolicyRebindRequest>,
    ) => ReadonlyArray<ThreadPolicyRebindRequest>,
  ) => Effect.Effect<ReadonlyArray<ThreadPolicyRebindRequest>, ThreadPolicyRecoveryStorageError>;
  readonly clearEnvironment: (
    environmentId: ThreadPolicyRebindRequest["scope"]["environmentId"],
  ) => Effect.Effect<void, ThreadPolicyRecoveryStorageError>;
}

export function makeThreadPolicyRecoveryStore(
  modify: (
    next: (stored: string | null) => string | null,
  ) => Effect.Effect<void, ThreadPolicyRecoveryStorageError>,
): ThreadPolicyRecoveryStoreShape {
  // Platforms whose `modify` reads and writes in separate steps rely on this to not interleave.
  const lock = Semaphore.makeUnsafe(1);
  const update: ThreadPolicyRecoveryStoreShape["update"] = (change) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        let result: ReadonlyArray<ThreadPolicyRebindRequest> = [];
        return modify((raw) => {
          const decoded = raw === null ? undefined : decodeStored(raw);
          const stored =
            decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value.entries : [];
          result = change(stored);
          return result === stored ? null : encodeStored({ entries: result });
        }).pipe(Effect.map(() => result));
      }),
    );
  return {
    update,
    clearEnvironment: (environmentId) =>
      update((stored) =>
        stored.some((entry) => entry.scope.environmentId === environmentId)
          ? stored.filter((entry) => entry.scope.environmentId !== environmentId)
          : stored,
      ).pipe(Effect.asVoid),
  };
}

export class ThreadPolicyRecoveryStore extends Context.Reference<ThreadPolicyRecoveryStoreShape>(
  "@t3tools/client-runtime/state/ThreadPolicyRecoveryStore",
  {
    defaultValue: () => {
      let value: string | null = null;
      return makeThreadPolicyRecoveryStore((next) =>
        Effect.sync(() => {
          value = next(value) ?? value;
        }),
      );
    },
  },
) {}

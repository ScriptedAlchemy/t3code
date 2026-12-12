import {
  makeThreadPolicyRecoveryStore,
  ThreadPolicyRecoveryStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

export interface ThreadPolicyRecoveryFile {
  readonly read: () => Promise<string | null>;
  readonly write: (value: string) => Promise<void>;
}

export const makeFileThreadPolicyRecoveryStore = (file: ThreadPolicyRecoveryFile) =>
  makeThreadPolicyRecoveryStore((next) =>
    Effect.tryPromise({
      try: async () => {
        const value = next(await file.read());
        if (value !== null) await file.write(value);
      },
      catch: (cause) => new ThreadPolicyRecoveryStorageError({ cause }),
    }),
  );

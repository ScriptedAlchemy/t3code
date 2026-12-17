import {
  makeThreadPolicyRecoveryStore,
  ThreadPolicyRecoveryStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { writeFileAtomically } from "../lib/atomic-file";

export const makeMobileThreadPolicyRecoveryStore = (
  open: () => Promise<{
    read: () => Promise<string | null>;
    write: (contents: string) => Promise<void>;
  }>,
) =>
  makeThreadPolicyRecoveryStore((next) =>
    Effect.tryPromise({
      try: async () => {
        const file = await open();
        const value = next(await file.read());
        if (value !== null) await file.write(value);
      },
      catch: (cause) => new ThreadPolicyRecoveryStorageError({ cause }),
    }),
  );

/** Keep pending commands outside the client cache so a reload retries the same command id. */
export const mobileThreadPolicyRecoveryStore = makeMobileThreadPolicyRecoveryStore(async () => {
  const { File, Paths } = await import("expo-file-system");
  const file = new File(Paths.document, "thread-policy-recovery.json");
  return {
    read: async () => (file.exists ? file.text() : null),
    write: (value) => writeFileAtomically(file, value),
  };
});

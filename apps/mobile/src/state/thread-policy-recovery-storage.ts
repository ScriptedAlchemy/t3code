import {
  makeThreadPolicyRecoveryStore,
  ThreadPolicyRecoveryStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { writeFileAtomically } from "../lib/atomic-file";

/** A file outside the client cache, so a reload after a lost reply retries the same command id. */
export const mobileThreadPolicyRecoveryStore = makeThreadPolicyRecoveryStore((next) =>
  Effect.tryPromise({
    try: async () => {
      const { File, Paths } = await import("expo-file-system");
      const file = new File(Paths.document, "thread-policy-recovery.json");
      const value = next(file.exists ? await file.text() : null);
      if (value !== null) await writeFileAtomically(file, value);
    },
    catch: (cause) => new ThreadPolicyRecoveryStorageError({ cause }),
  }),
);

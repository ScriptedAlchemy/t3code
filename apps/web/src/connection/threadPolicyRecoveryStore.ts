import {
  makeThreadPolicyRecoveryStore,
  ThreadPolicyRecoveryStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

const KEY = "t3code:thread-policy-recovery";

/** In localStorage, so a reload after a lost reply retries the same command id. */
export const browserThreadPolicyRecoveryStore = makeThreadPolicyRecoveryStore((next) =>
  Effect.try({
    try: () => {
      const value = next(window.localStorage.getItem(KEY));
      if (value !== null) window.localStorage.setItem(KEY, value);
    },
    catch: (cause) => new ThreadPolicyRecoveryStorageError({ cause }),
  }),
);

// oxlint-disable effecttsgo/global-timers -- the lock is shared with the standalone launcher and waits outside Effect.
import {
  featureInstallationRoot,
  ProviderInstallationError,
} from "@t3tools/plugin-api/installation";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import { pluginWriteError } from "./pluginArtifactStore.ts";

const RETRY_MS = 50;

const hold = (lockFile: string, keepWaiting?: () => boolean) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        acquireServiceSelectionLock(
          lockFile,
          keepWaiting && {
            waitForRetry: () =>
              keepWaiting()
                ? new Promise((resolve) => setTimeout(resolve, RETRY_MS))
                : Promise.reject(
                    new ProviderInstallationError({ problem: "A plugin change is running." }),
                  ),
          },
        ),
      catch: (cause) =>
        pluginWriteError(
          "Another plugin change is still running. Try again when it is done.",
          cause,
        ),
    }),
    (release) => Effect.sync(release).pipe(Effect.catchDefect((cause) => Effect.logWarning(cause))),
  );

/**
 * Held by every change to the installed plugins, from any process, and by a start while it decides
 * which of them may run. `patienceMs` gives up sooner than a change that a user asked for.
 */
export const holdPluginChangeLock = Effect.fn("PluginChangeLock.hold")(function* (
  stateDir: string,
  patienceMs?: number,
) {
  const lockFile = (yield* Path.Path).join(stateDir, "plugin-changes");
  let waits = patienceMs === undefined ? Infinity : patienceMs / RETRY_MS;
  yield* hold(lockFile, patienceMs === undefined ? undefined : () => waits-- > 0);
});

/**
 * The lock the feature installer holds while it changes the selection and removes saved access.
 * The installer can wait for the holder's caller, so `wanted` must turn false when that happens.
 */
export const holdFeatureSelectionLock = Effect.fn("PluginChangeLock.holdFeatureSelection")(
  function* (stateDir: string, patienceMs: number, wanted: () => boolean) {
    const root = yield* featureInstallationRoot(stateDir);
    let waits = patienceMs / RETRY_MS;
    yield* hold((yield* Path.Path).join(root, "activation.json"), () => wanted() && waits-- > 0);
  },
);

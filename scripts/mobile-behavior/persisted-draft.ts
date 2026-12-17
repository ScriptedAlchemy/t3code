// oxlint-disable effecttsgo/node-builtin-import -- Observes the native draft file's atomic rename.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { OrchestrationMessageContext } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { DeviceError } from "./device.ts";

export const waitPersistedDraft = Effect.fn("nativeDevice.waitPersistedDraft")(function* (
  directory: string,
  key: string,
  expected: { readonly text: string; readonly context: OrchestrationMessageContext | null },
) {
  const draftDirectory = NodePath.join(directory, "Documents/composer-drafts");
  const persisted = yield* Deferred.make<void>();
  let finished = false;
  const check = () => {
    if (finished) return;
    try {
      const document = JSON.parse(
        NodeFS.readFileSync(NodePath.join(draftDirectory, "drafts.json"), "utf8"),
      ) as { drafts: Record<string, { text: string; context?: OrchestrationMessageContext }> };
      const stored = document.drafts[key];
      if (
        stored?.text === expected.text &&
        JSON.stringify(stored.context ?? null) === JSON.stringify(expected.context)
      ) {
        finished = true;
        Deferred.doneUnsafe(persisted, Effect.void);
      }
    } catch {
      // The atomic file may not exist until the first edit has persisted.
    }
  };
  // A callback canceller only runs on interruption; the scope closes the watcher on success too.
  yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.watch(draftDirectory, check)),
    (watcher) =>
      Effect.sync(() => {
        finished = true;
        watcher.close();
      }),
  );
  check();
  // Directory notifications can be missed when the native client replaces the file.
  const recheck = Effect.sleep("250 millis").pipe(
    Effect.andThen(Effect.sync(check)),
    Effect.forever,
  );
  yield* Deferred.await(persisted).pipe(
    Effect.raceFirst(recheck),
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => {
        // A directory watch can miss a rename during startup. Check the file before declaring failure.
        check();
        return finished
          ? Effect.void
          : Effect.fail(new DeviceError({ message: `The real draft ${key} did not persist.` }));
      },
    }),
  );
}, Effect.scoped);

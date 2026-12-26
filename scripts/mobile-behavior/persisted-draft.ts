// oxlint-disable effecttsgo/node-builtin-import -- Observes the native draft file's atomic rename.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { DeviceError } from "./device.ts";

type PersistedDraft = {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | null;
};

function matchesDraft(stored: PersistedDraft | undefined, expected: PersistedDraft) {
  return (
    stored?.text === expected.text &&
    JSON.stringify(stored.context ?? null) === JSON.stringify(expected.context ?? null)
  );
}

export const waitForPersistedDrafts = Effect.fn("nativeDevice.waitForPersistedDrafts")(function* <
  E,
  R,
>(
  observe: Effect.Effect<Readonly<Record<string, PersistedDraft>> | undefined, E, R>,
  expected: Readonly<Record<string, PersistedDraft>>,
) {
  const keys = Object.entries(expected);
  return yield* observe.pipe(
    Effect.map((drafts) =>
      drafts && keys.every(([key, draft]) => matchesDraft(drafts[key], draft)) ? drafts : undefined,
    ),
    Effect.repeat({
      while: (drafts) => drafts === undefined,
      schedule: Schedule.spaced("250 millis"),
    }),
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () =>
        Effect.fail(
          new DeviceError({ message: "The Android draft file did not contain both exact drafts." }),
        ),
    }),
  );
});

export const waitPersistedDraft = Effect.fn("nativeDevice.waitPersistedDraft")(function* (
  directory: string,
  key: string,
  expected: PersistedDraft,
  watch: (path: string, changed: () => void) => NodeFS.FSWatcher = NodeFS.watch,
) {
  const draftDirectory = NodePath.join(directory, "Documents/composer-drafts");
  const persisted = yield* Deferred.make<void>();
  let finished = false;
  const check = () => {
    if (finished) return;
    try {
      const document = JSON.parse(
        NodeFS.readFileSync(NodePath.join(draftDirectory, "drafts.json"), "utf8"),
      ) as { drafts: Record<string, PersistedDraft> };
      if (matchesDraft(document.drafts[key], expected)) {
        finished = true;
        Deferred.doneUnsafe(persisted, Effect.void);
      }
    } catch {
      // The atomic file may not exist until the first edit has persisted.
    }
  };
  // A callback canceller only runs on interruption; the scope closes the watcher on success too.
  yield* Effect.acquireRelease(
    Effect.sync(() => watch(draftDirectory, check)),
    (watcher) =>
      Effect.sync(() => {
        finished = true;
        watcher.close();
      }),
  );
  check();
  yield* Deferred.await(persisted).pipe(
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

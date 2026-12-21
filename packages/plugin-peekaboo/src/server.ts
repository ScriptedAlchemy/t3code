import type { PluginOperationScope, PluginPreviewTarget } from "@t3tools/contracts";
import { FeaturePreviews } from "@t3tools/plugin-api/feature-preview";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { makePeekaboo, localHost } from "./peekaboo.ts";
import { apps, identity, observe, preview, stop, windows } from "./release.ts";

const adapter = makePeekaboo(localHost);

interface Selection {
  readonly scope: PluginOperationScope;
  readonly expires: number;
  readonly target: PluginPreviewTarget;
}

export const featurePlugin = {
  ...identity,
  target: "node",
  previews: [adapter.implementation],
  activate: Effect.sync(() => {
    const choices = new Map<string, Selection>();
    const clearChoices = (threadId: PluginOperationScope["threadId"], now: number) => {
      for (const [key, entry] of choices) {
        if (entry.expires <= now || entry.scope.threadId === threadId) choices.delete(key);
      }
    };
    return [
      implementFeatureOperation(apps, () =>
        adapter.apps.pipe(
          Effect.map((rows) => rows.slice(0, 100).map(({ appId, name }) => ({ appId, name }))),
        ),
      ),
      implementFeatureOperation(
        windows,
        Effect.fn("Peekaboo.listWindows")(function* ({ appId }) {
          const { scope } = yield* FeatureInvocation;
          const rows = yield* adapter.windows(appId);
          const now = yield* Clock.currentTimeMillis;
          clearChoices(scope.threadId, now);
          return rows.slice(0, 48).map((row) => {
            if (choices.size >= 512) choices.delete(choices.keys().next().value!);
            // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- Federated handlers have no host SecureRandom service.
            const windowId = crypto.randomUUID();
            choices.set(windowId, {
              scope,
              expires: now + 60_000,
              target: {
                executionHostId: scope.environmentId,
                sourceSessionId: appId,
                targetId: row.id,
                title: row.title,
              },
            });
            return { windowId, title: row.title };
          });
        }),
      ),
      implementFeatureOperation(
        observe,
        Effect.fn("Peekaboo.observe")(function* (input) {
          const { scope } = yield* FeatureInvocation;
          const previews = yield* FeaturePreviews;
          let handle = input.handle;
          if (input.windowId !== undefined) {
            const now = yield* Clock.currentTimeMillis;
            const entry = choices.get(input.windowId);
            if (
              !entry ||
              entry.expires <= now ||
              entry.scope.environmentId !== scope.environmentId ||
              entry.scope.projectId !== scope.projectId ||
              entry.scope.threadId !== scope.threadId
            )
              return yield* Effect.fail("window-lost" as const);
            clearChoices(scope.threadId, now);
            handle = yield* previews.open(preview.localId, entry.target);
          }
          if (!handle) return yield* Effect.fail("window-lost" as const);
          const session = handle;
          const { observation } = yield* previews.observe(session).pipe(
            Effect.onError(() => previews.end(session).pipe(Effect.ignore)),
            Effect.mapError((error) => error.reason ?? error),
          );
          return { handle, observation };
        }),
      ),
      implementFeatureOperation(
        stop,
        Effect.fn("Peekaboo.stop")(function* (handle) {
          const previews = yield* FeaturePreviews;
          const { scope } = yield* FeatureInvocation;
          clearChoices(scope.threadId, yield* Clock.currentTimeMillis);
          yield* previews.end(handle);
          return { stopped: true };
        }),
      ),
    ];
  }),
} satisfies ServerFeaturePlugin;

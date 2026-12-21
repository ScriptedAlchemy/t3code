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
  readonly sessionId: string;
  readonly expires: number;
  readonly target: PluginPreviewTarget;
}

export const featurePlugin = {
  ...identity,
  target: "node",
  previews: [adapter.implementation],
  activate: Effect.sync(() => {
    const selections = new WeakMap<object, Map<string, Selection>>();
    return [
      implementFeatureOperation(apps, () =>
        adapter.apps.pipe(
          Effect.map((rows) => rows.slice(0, 100).map(({ appId, name }) => ({ appId, name }))),
        ),
      ),
      implementFeatureOperation(
        windows,
        Effect.fn("Peekaboo.listWindows")(function* ({ appId }) {
          const { scope, principal } = yield* FeatureInvocation;
          const { selectionScope } = yield* FeaturePreviews;
          if (!selectionScope) return yield* Effect.fail("window-lost" as const);
          const rows = yield* adapter.windows(appId);
          const now = yield* Clock.currentTimeMillis;
          const choices = new Map<string, Selection>();
          selections.set(selectionScope, choices);
          return rows.slice(0, 48).map((row) => {
            // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- Federated handlers have no host SecureRandom service.
            const windowId = crypto.randomUUID();
            choices.set(windowId, {
              scope,
              sessionId: principal.sessionId,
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
          const { scope, principal } = yield* FeatureInvocation;
          const previews = yield* FeaturePreviews;
          let handle = input.handle;
          if (input.windowId !== undefined) {
            const now = yield* Clock.currentTimeMillis;
            if (!previews.selectionScope) return yield* Effect.fail("window-lost" as const);
            const entry = selections.get(previews.selectionScope)?.get(input.windowId);
            if (
              !entry ||
              entry.sessionId !== principal.sessionId ||
              entry.expires <= now ||
              entry.scope.environmentId !== scope.environmentId ||
              entry.scope.projectId !== scope.projectId ||
              entry.scope.threadId !== scope.threadId
            )
              return yield* Effect.fail("window-lost" as const);
            selections.delete(previews.selectionScope);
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
          yield* previews.end(handle);
          if (previews.selectionScope) selections.delete(previews.selectionScope);
          return { stopped: true };
        }),
      ),
    ];
  }),
} satisfies ServerFeaturePlugin;

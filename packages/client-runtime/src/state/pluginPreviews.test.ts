import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginPreviewSession, PluginPreviewSnapshot } from "@t3tools/contracts/pluginPreview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "@rstest/core";

import { createThreadPluginPreviewSessionsAtom } from "./pluginPreviews.ts";

it("lists only the live sessions of the thread", () => {
  const environmentId = EnvironmentId.make("environment");
  const session = (
    sessionId: string,
    status: PluginPreviewSession["status"],
    threadId = "thread",
  ): PluginPreviewSession =>
    ({
      sessionId,
      incarnation: "1",
      scope: { environmentId, threadId: ThreadId.make(threadId) } as PluginPreviewSession["scope"],
      previewTitle: "Mac Windows",
      target: { title: "Notes" } as PluginPreviewSession["target"],
      status,
      observation: null,
    }) as PluginPreviewSession;
  const live = session("live", "active");
  const snapshot = Atom.make(
    AsyncResult.success<PluginPreviewSnapshot>({
      sessions: [
        session("stopped", "ended"),
        live,
        session("plugin-gone", "unavailable"),
        session("elsewhere", "active", "other"),
      ],
    }),
  );
  const sessions = createThreadPluginPreviewSessionsAtom(
    (() => snapshot) as unknown as Parameters<typeof createThreadPluginPreviewSessionsAtom>[0],
  );
  const registry = AtomRegistry.make();
  expect(registry.get(sessions(environmentId)(ThreadId.make("thread")))).toEqual([live]);
  registry.dispose();
});

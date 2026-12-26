import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PluginContextRecord } from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";

import { type DraftId, useComposerDraftStore } from "../src/composerDraftStore";

const decodePluginContext = Schema.decodeSync(PluginContextRecord);

/** Gives a draft an inline plugin chip that refuses to leave `scope`. */
export function attachBlockedPluginContext(
  draftId: DraftId,
  scope: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
) {
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, "Review [Build](t3-context://v1/plugin/build)");
  const record = decodePluginContext({
    version: 1,
    kind: "plugin",
    contextId: "build",
    pluginId: "example/build",
    codecId: "excerpt",
    schemaVersion: 1,
    required: true,
    scope: { environmentId: scope.environmentId, projectId: scope.projectId, threadId: null },
    scopePolicy: "block",
    label: "Build",
    sources: [{ sourceId: "build", sourceRevision: "r1" }],
    payload: { lines: ["done"] },
  });
  useComposerDraftStore.setState((state) => ({
    draftsByThreadKey: {
      ...state.draftsByThreadKey,
      [draftId]: { ...state.draftsByThreadKey[draftId]!, extensionContexts: [record] },
    },
  }));
}

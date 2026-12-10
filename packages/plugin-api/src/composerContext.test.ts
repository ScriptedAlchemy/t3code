import {
  ComposerContextId,
  EnvironmentId,
  PluginContextRecord,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { createComposerController } from "./ui.ts";
import { defineComposerContextCodec } from "./composerContext.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import type { UiPluginRelease } from "./uiRelease.ts";

const scope = {
  environmentId: EnvironmentId.make("environment-a"),
  projectId: ProjectId.make("project-a"),
  threadId: ThreadId.make("thread-a"),
};
const record: PluginContextRecord = {
  version: 1,
  kind: "plugin",
  contextId: ComposerContextId.make("context-a"),
  label: "Build log",
  pluginId: "example/context",
  codecId: "excerpt",
  schemaVersion: 1,
  required: true,
  scope,
  scopePolicy: "block",
  sources: [{ sourceId: "build-1", sourceRevision: "sha-1" }],
  payload: { text: "Build succeeded", revision: "sha-1" },
};
const release: UiPluginRelease = {
  format: 1,
  pluginId: record.pluginId,
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    { localId: record.codecId, kind: "composer.context.codec", schemaVersion: 1, order: 0 },
  ],
  artifacts: { web: { entry: "/plugins/context/mf-manifest.json", expose: "./ui" } },
};
const payload = Schema.Struct({ text: Schema.String, revision: Schema.String });
function createRegistry(
  prepare: Parameters<typeof defineComposerContextCodec<typeof payload.Type>>[0]["prepare"],
) {
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  const codec = defineComposerContextCodec({ schemaVersion: 1, payload, prepare });
  const module = {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [{ localId: record.codecId, kind: "composer.context.codec", codec }],
    },
  };
  const unregister = registry.register(release, module);
  return { registry, unregister, module };
}

describe("composer context codec lifecycle", () => {
  it("never exposes mutable host payloads through the public controller", () => {
    const original = { ...record, payload: { text: "original", revision: "sha-1" } };
    const owner = createComposerController(
      {
        environmentId: scope.environmentId,
        projectId: scope.projectId,
        threadId: scope.threadId,
        draftKey: "draft-a",
        revision: 1,
        text: "",
        attachmentCount: 0,
        canEdit: true,
        canSubmit: true,
        disabledReason: null,
        isRunning: false,
        extensionContexts: [original],
      },
      {
        appendText: () => true,
        replaceText: () => true,
        requestSubmit: () => true,
        addContext: () => true,
        removeContext: () => true,
      },
    );
    const snapshot = owner.controller.getSnapshot();
    original.payload.text = "changed outside controller";
    expect(snapshot.extensionContexts?.[0]?.payload).toEqual({
      text: "original",
      revision: "sha-1",
    });
    expect(Object.isFrozen(snapshot.extensionContexts?.[0]?.payload)).toBe(true);
    expect(owner.controller.actions.addContext(record)).toBe(true);
    owner.dispose();
    expect(owner.controller.actions.addContext(record)).toBe(false);
    expect(owner.controller.actions.removeContext(record.contextId)).toBe(false);
  });
  it("prepares an immutable source snapshot without changing the draft or unknown envelope", async () => {
    const live = {
      text: "Build succeeded",
      sources: [{ sourceId: "build-1", sourceRevision: "sha-1" }],
    };
    const { registry } = createRegistry((value, input) => {
      expect(value.text).toBe("Build succeeded");
      expect(input.scope).toEqual(scope);
      expect(Object.isFrozen(input.scope)).toBe(true);
      return live;
    });
    const unknown = {
      version: 1 as const,
      kind: "future-note",
      contextId: ComposerContextId.make("unknown-a"),
      label: "Future note",
      payload: { nested: [1, { retained: true }] },
    };
    const result = await registry.prepareContext(
      [record, unknown],
      scope,
      new AbortController().signal,
      () => true,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected prepared context");
    expect(result.records[0]).toEqual({ ...record, prepared: { ...live, releaseId: "v1" } });
    expect(result.records[1]).toEqual(unknown);
    live.text = "Changed source";
    live.sources[0]!.sourceRevision = "sha-2";
    expect((result.records[0] as PluginContextRecord).prepared?.text).toBe("Build succeeded");
    expect(Object.isFrozen((result.records[0] as PluginContextRecord).prepared?.sources[0])).toBe(
      true,
    );
    expect(record.prepared).toBeUndefined();
    registry.dispose();
  });

  it("blocks required unavailable codecs while preserving optional opaque context", async () => {
    const { registry, unregister, module } = createRegistry(() => ({ text: "ready", sources: [] }));
    unregister();
    expect(registry.inspectContext([record], scope)?.reason).toBe("unavailable");
    const optional = {
      ...record,
      required: false,
      prepared: { text: "old", sources: [], releaseId: "old" },
    };
    expect(
      await registry.prepareContext([optional], scope, new AbortController().signal, () => true),
    ).toEqual({ ok: true, records: [{ ...record, required: false }] });
    registry.register(release, module);
    expect(registry.inspectContext([record], scope)).toBeNull();
    expect(registry.inspectContext([{ ...record, schemaVersion: 2 }], scope)?.reason).toBe(
      "unavailable",
    );
    registry.dispose();
  });

  it("rejects malformed payloads, foreign scope and oversized preparation before dispatch", async () => {
    const { registry } = createRegistry(() => ({ text: "x".repeat(64_001), sources: [] }));
    expect(
      registry.inspectContext([{ ...record, payload: { text: 7, revision: "sha" } }], scope)
        ?.reason,
    ).toBe("invalid");
    expect(
      registry.inspectContext([record], { ...scope, environmentId: EnvironmentId.make("other") })
        ?.reason,
    ).toBe("scope");
    expect(
      registry.inspectContext([{ ...record, scopePolicy: "retain" }], {
        ...scope,
        projectId: null,
      }),
    ).toBeNull();
    expect(
      (await registry.prepareContext([record], scope, new AbortController().signal, () => true)).ok,
    ).toBe(false);
    registry.dispose();
  });

  it.each(["unload", "replace", "draft", "abort"] as const)(
    "rejects a late preparation after %s",
    async (change) => {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<{ text: string; sources: [] }>();
      const { registry, unregister, module } = createRegistry(() => {
        entered.resolve();
        return finish.promise;
      });
      const abort = new AbortController();
      let current = true;
      const pending = registry.prepareContext([record], scope, abort.signal, () => current);
      await entered.promise;
      if (change === "unload" || change === "replace") unregister();
      if (change === "replace") registry.register(release, module);
      if (change === "draft") current = false;
      if (change === "abort") abort.abort();
      finish.resolve({ text: "late", sources: [] });
      expect(await pending).toMatchObject({ ok: false, reason: "changed" });
      registry.dispose();
    },
  );
});

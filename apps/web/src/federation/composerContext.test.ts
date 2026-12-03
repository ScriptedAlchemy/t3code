import {
  ComposerContextId,
  EnvironmentId,
  PluginContextRecord,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { defineComposerContextCodec } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  DraftId,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { snapshotComposerSend } from "../components/ChatView.logic";
import { restoreComposerDraft } from "../components/chat/chatViewSend";
import { composerDraftContentChanged } from "../components/chat/composerSend.logic";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { installUiComposition } from "./uiComposition";
import { prepareComposerExtensionContext } from "./composerContext";

const scope = {
  environmentId: EnvironmentId.make("environment-local"),
  projectId: ProjectId.make("project-a"),
  threadId: ThreadId.make("thread-a"),
};
const target = DraftId.make("draft-codec");
const record: PluginContextRecord = {
  version: 1,
  kind: "plugin",
  contextId: ComposerContextId.make("context-a"),
  label: "Build log",
  pluginId: "example/context",
  codecId: "excerpt",
  schemaVersion: 1,
  required: true,
  scopePolicy: "block",
  scope,
  sources: [{ sourceId: "build-1", sourceRevision: "sha-1" }],
  payload: { text: "Opaque source data" },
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
  artifacts: { web: { entry: "/context/mf-manifest.json", expose: "./ui" } },
};
function install(
  prepare: () => Promise<{ text: string; sources: [] }> | { text: string; sources: [] },
) {
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  const unload = registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: "1",
      target: "web",
      contributions: [
        {
          localId: record.codecId,
          kind: "composer.context.codec",
          codec: defineComposerContextCodec({
            schemaVersion: 1,
            payload: Schema.Struct({ text: Schema.String }),
            prepare,
          }),
        },
      ],
    },
  });
  return { registry, unload, dispose: installUiComposition(registry) };
}
beforeEach(() => {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

describe("draft context host paths", () => {
  it("restores a failed send's opaque context after context added while it was sending", () => {
    const snapshot = snapshotComposerSend({
      prompt: formatComposerContextReference(record),
      images: [],
      files: [],
      terminalContexts: [],
      sendableTerminalContexts: [],
      previewAnnotations: [],
      reviewComments: [],
      threadContexts: [],
      environmentContexts: [],
      extensionContexts: [record],
      replyTo: null,
    });
    const added = {
      ...record,
      contextId: ComposerContextId.make("added-while-sending"),
      label: "New context",
    };
    const store = useComposerDraftStore.getState();
    store.setExtensionContexts(target, [added]);
    restoreComposerDraft(target, snapshot);
    expect(store.getComposerDraft(target)?.extensionContexts).toEqual([added, record]);
    expect(store.getComposerDraft(target)?.prompt).toContain(record.contextId);
    expect(store.getComposerDraft(target)?.prompt).toContain(added.contextId);
    expect(snapshot.extensionContexts).toEqual([record]);
  });

  it("keeps scoped payloads through stash storage and restores them atomically to their original thread", () => {
    const store = useComposerDraftStore.getState();
    const thread = { environmentId: scope.environmentId, threadId: scope.threadId };
    const stash = DraftId.make("stash-context");
    store.setExtensionContexts(thread, [record]);
    const prompt = store.getComposerDraft(thread)!.prompt;
    store.moveComposerContent(thread, stash);
    expect(store.getComposerDraft(stash)?.extensionContexts).toEqual([record]);
    expect(store.getComposerDraft(thread)?.extensionContexts ?? []).toEqual([]);
    store.moveComposerContent(stash, thread);
    expect(store.getComposerDraft(thread)?.extensionContexts).toEqual([record]);
    expect(store.getComposerDraft(thread)?.prompt).toBe(prompt);
    expect(store.getComposerDraft(stash)?.extensionContexts ?? []).toEqual([]);
  });

  it("invalidates prepared input after a project move even when its opaque envelope may be retained", async () => {
    const installed = install(() => ({ text: "Prepared for old scope", sources: [] }));
    try {
      const store = useComposerDraftStore.getState();
      store.setProjectDraftThreadId(
        { environmentId: scope.environmentId, projectId: scope.projectId },
        target,
      );
      store.setExtensionContexts(target, [{ ...record, scopePolicy: "retain" }]);
      const draft = store.getComposerDraft(target)!;
      const prepared = await prepareComposerExtensionContext({
        target,
        prompt: draft.prompt,
        records: draft.extensionContexts!,
        scope,
      });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) throw new Error(prepared.message);
      expect(prepared.isCodeCurrent()).toBe(true);
      store.setProjectDraftThreadId(
        { environmentId: scope.environmentId, projectId: ProjectId.make("project-b") },
        target,
      );
      expect(store.getComposerDraft(target)?.extensionContexts).toHaveLength(1);
      expect(prepared.isCodeCurrent()).toBe(false);
    } finally {
      installed.dispose();
    }
  });

  it("persists unavailable and unknown envelopes, then atomically removes scope-bound context on a move", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(
      { environmentId: scope.environmentId, projectId: scope.projectId },
      target,
    );
    const unknown = {
      version: 1 as const,
      kind: "future-note",
      contextId: ComposerContextId.make("future-a"),
      label: "Future note",
      payload: { keep: [1, 2] },
    };
    store.setExtensionContexts(target, [
      { ...record, scope: { ...scope, threadId: null }, scopePolicy: "remove" },
      unknown,
    ]);
    const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
    const merge = useComposerDraftStore.persist.getOptions().merge!;
    const hydrated = merge(JSON.parse(JSON.stringify(persisted)), useComposerDraftStore.getState());
    expect(hydrated.draftsByThreadKey[target]?.extensionContexts).toEqual(
      store.getComposerDraft(target)?.extensionContexts,
    );
    const observations: Array<{ project: string | null; count: number; text: string }> = [];
    const stop = useComposerDraftStore.subscribe((state) =>
      observations.push({
        project: state.getDraftSession(target)?.projectId ?? null,
        count: state.getComposerDraft(target)?.extensionContexts?.length ?? 0,
        text: state.getComposerDraft(target)?.prompt ?? "",
      }),
    );
    store.setProjectDraftThreadId(
      { environmentId: scope.environmentId, projectId: ProjectId.make("project-b") },
      target,
    );
    stop();
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ project: "project-b", count: 1 });
    expect(observations[0]?.text).not.toContain("context-a");
    expect(observations[0]?.text).toContain("future-a");
    expect(store.getComposerDraft(target)?.extensionContexts).toEqual([unknown]);
  });

  it("refuses a blocked scope move without changing content, mapping or stored scope", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(
      { environmentId: scope.environmentId, projectId: scope.projectId },
      target,
    );
    store.setExtensionContexts(target, [{ ...record, scope: { ...scope, threadId: null } }]);
    const before = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(
      { environmentId: scope.environmentId, projectId: ProjectId.make("project-b") },
      target,
    );
    expect(useComposerDraftStore.getState()).toBe(before);
  });

  it("detects payload-only edits and projects only the immutable prepared value", async () => {
    const installed = install(() => ({ text: "Prepared snapshot", sources: [] }));
    try {
      const store = useComposerDraftStore.getState();
      store.setExtensionContexts(target, [record]);
      const before = store.getComposerDraft(target)!;
      const prepared = await prepareComposerExtensionContext({
        target,
        prompt: before.prompt,
        records: before.extensionContexts!,
        scope,
      });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) throw new Error(prepared.message);
      store.setExtensionContexts(target, [{ ...record, payload: { text: "New source data" } }]);
      expect(composerDraftContentChanged(before, store.getComposerDraft(target))).toBe(true);
      const projection = projectComposerContextForProvider({
        text: before.prompt,
        records: prepared.records,
      });
      expect(projection).toContain("Prepared snapshot");
      expect(projection).not.toContain("Opaque source data");
      expect(projection).not.toContain("New source data");
      installed.unload();
      expect(prepared.isCodeCurrent()).toBe(false);
      expect(
        projectComposerContextForProvider({ text: before.prompt, records: prepared.records }),
      ).toBe(projection);
    } finally {
      installed.dispose();
    }
  });

  it.each(["draft edit", "codec unload"])(
    "cancels actual pending preparation on %s",
    async (change) => {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<{ text: string; sources: [] }>();
      const installed = install(() => {
        entered.resolve();
        return finish.promise;
      });
      try {
        const store = useComposerDraftStore.getState();
        store.setExtensionContexts(target, [record]);
        const draft = store.getComposerDraft(target)!;
        const pending = prepareComposerExtensionContext({
          target,
          prompt: draft.prompt,
          records: draft.extensionContexts!,
          scope,
        });
        await entered.promise;
        if (change === "draft edit") store.setPrompt(target, `${draft.prompt} changed`);
        else installed.unload();
        expect((await pending).ok).toBe(false);
        finish.resolve({ text: "late", sources: [] });
        await finish.promise;
      } finally {
        installed.dispose();
      }
    },
  );

  it("blocks a missing opaque payload instead of dispatching its inline label", async () => {
    const prompt = formatComposerContextReference(record);
    expect((await prepareComposerExtensionContext({ target, prompt, records: [], scope })).ok).toBe(
      false,
    );
    expect(() => projectComposerContextForProvider({ text: prompt, records: [record] })).toThrow(
      "prepared snapshot",
    );
  });
});

import { createMemoryHistory } from "@tanstack/react-router";
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId, type PluginContextRecord } from "@t3tools/contracts/composerContext";
import type { PluginOperationInput } from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { defineComposerContextCodec, type PluginSearchQuery } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextClipboardHtml,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  copiedComposerPlugin,
  rememberCopiedComposerAttachments,
} from "~/lib/copiedComposerAttachments";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import type { TiptapEditorHTMLElement } from "@tiptap/react";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { composerTargetKey, useComposerDraftStore } from "~/composerDraftStore";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { usePromptStashStore } from "~/promptStashStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  publishFeaturePlugins,
  rejectPendingCommand,
  threadWithHistory,
} from "./fakeEnvironment";
import { act, render } from "./render";
import {
  admitPastedComposerContext,
  bindComposerContext,
  prepareComposerContext,
  prepareInlineComposerContexts,
  reattachInlineComposerContexts,
} from "~/components/chat/composerContextAction";
import { pressKeys } from "./browserActions";

/** Accepts attachment uploads, but only once `finish` is called. */
function holdAttachmentUploads() {
  const started = Promise.withResolvers<XMLHttpRequest>();
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "context-upload", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/context-upload", expiresAt: 0 }),
  );
  const status = rs.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = rs.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    started.resolve(this);
  });
  return {
    finish: async () => (await started.promise).dispatchEvent(new ProgressEvent("load")),
    [Symbol.dispose]() {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

it.each(["standalone", "mixed", "bare"] as const)("authorizes a %s draft on send", async (mode) => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory(mode, 1);
  const target = { environmentId: ENVIRONMENT_ID, threadId: thread.id };
  const scope = { ...target, projectId: PROJECT_ID };
  const declaration = {
    kind: "composer.context.codec",
    localId: "citation",
    order: 1,
    schemaVersion: 1,
  } as const;
  const release = {
    format: 1,
    pluginId: "example/citations",
    releaseId: "v1",
    ...uiHostCompatibility,
    contributions: [declaration],
    artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./ui" } },
  } as const;
  const operation = { localId: "lookup", version: "1", scope: "thread", access: "read" } as const;
  const lookup = defineFeatureOperation({
    ...operation,
    input: Schema.String,
    output: Schema.String,
    error: Schema.String,
  });
  const plugin = {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: featureHostCompatibility.hostApiVersion,
    generation: "active",
    available: true,
    operations: [operation],
  };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => mode === "bare" && command.type === "message.dispatch",
    featurePlugins: [plugin],
  });
  const requests: PluginOperationInput[] = [];
  let revision = "r1";
  let retainedRead: PluginSearchQuery | undefined;
  using _read = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    requests.push(input);
    return Effect.succeed({ requestId: input.requestId, value: revision });
  });
  const codec = defineComposerContextCodec({
    schemaVersion: 1,
    payload: Schema.Literal("private-key"),
    action: {
      label: "Attach citation",
      async search({ query, invoke }) {
        retainedRead = invoke;
        const found = await invoke(lookup, query);
        return found.ok ? [{ label: "Decision 7", reference: "private-key" }] : [];
      },
    },
    async prepare(key, { invoke }) {
      const result = await invoke?.(lookup, key);
      if (!result?.ok) throw new Error();
      return {
        text: "recall 7",
        sources: [{ sourceId: "decisions/7", sourceRevision: result.value }],
      };
    },
  });
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  registry.register(release, {
    uiPlugin: { ...release, target: "web", contributions: [{ ...declaration, codec }] },
  });
  using _ui = { [Symbol.dispose]: installUiComposition(registry) };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot owns this router.
  let app = await render(<AppRoot router={router} />, { router: false });
  await using _app = { [Symbol.asyncDispose]: () => app[Symbol.asyncDispose]() };
  await expect.element(page.getByText(`Answer 0 for ${mode}.`)).toBeVisible();
  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const original = AsyncResult.getOrElse(appAtomRegistry.get(session), () => null);
  if (!original) throw new Error("No fixture session.");
  const owner = { ...original, sessionId: AuthSessionId.make("owner") };
  const setSession = (state: typeof owner) =>
    act(() => appAtomRegistry.ensureNode(session).setInitialValue(AsyncResult.success(state)));
  await setSession(owner);
  expect(registry.getSnapshot().contextCodecs).toHaveLength(1);
  expect(appAtomRegistry.get(session)).toMatchObject({ value: { sessionId: owner.sessionId } });
  expect(bindComposerContext(scope, registry.getSnapshot().contextCodecs[0]!)).not.toBeNull();
  const send = async () => {
    await page.getByTestId("composer-editor").click();
    await pressKeys("{Enter}");
  };
  if (mode !== "standalone") {
    let record: PluginContextRecord = {
      version: 1,
      kind: "plugin",
      contextId: ComposerContextId.make("inline"),
      label: "Decision 7",
      pluginId: release.pluginId,
      codecId: declaration.localId,
      schemaVersion: 1,
      required: true,
      scope,
      scopePolicy: "block",
      sources: [{ sourceId: "decisions/7", sourceRevision: "r1" }],
      payload: "private-key",
    };
    const reference = formatComposerContextReference(record);
    let prompt = reference;
    const key = composerTargetKey(target);
    const held = () => useComposerDraftStore.getState().getComposerDraft(target);
    if (mode === "mixed") {
      await act(() => useComposerDraftStore.getState().setPrompt(target, "Compare the code with"));
      await page.getByRole("button", { name: "Attach citation" }).click();
      await page.getByRole("searchbox", { name: "Attach citation" }).fill("invoice");
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await page.getByRole("button", { name: "Decision 7", exact: true }).click();
      await rs.waitFor(() => expect(held()?.extensionContexts).toHaveLength(1));
      const created = held()!;
      expect(created.extensionContext).toBeUndefined();
      expect(created.extensionContexts![0]).toMatchObject({
        ...record,
        contextId: expect.any(String),
      });
      record = created.extensionContexts![0]!;
      prompt = created.prompt;
      expect(prompt).toContain("Compare the code with");
      expect(prompt).toContain(formatComposerContextReference(record));

      window.dispatchEvent(new Event("beforeunload"));
      const stored = { ...localStorage };
      await app[Symbol.asyncDispose]();
      localStorage.clear();
      for (const [name, value] of Object.entries(stored)) localStorage.setItem(name, value);
      await useComposerDraftStore.persist.rehydrate();
      app = await render(<AppRoot router={router} />, { router: false });
      await expect.element(page.getByText(`Answer 0 for ${mode}.`)).toBeVisible();
      await setSession(owner);
      await expect
        .element(page.getByRole("button", { name: "Decision 7. Show details" }))
        .toBeVisible();
      expect(held()).toMatchObject({ prompt, extensionContexts: [record] });
      await page.getByTestId("composer-editor").click();
      await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
      await rs.waitFor(() => expect(held()?.extensionContexts ?? []).toEqual([]));
      await pressKeys("{ControlOrMeta>}z{/ControlOrMeta}");
      await rs.waitFor(() => expect(held()?.extensionContexts).toEqual([record]));
      await pressKeys("{ControlOrMeta>}s{/ControlOrMeta}");
      await rs.waitFor(() => {
        expect(usePromptStashStore.getState().entries[0]?.records).toEqual([record]);
        expect(held()?.extensionContexts ?? []).toEqual([]);
      });
      await pressKeys("{ControlOrMeta>}s{/ControlOrMeta}");
      await rs.waitFor(() => expect(held()?.extensionContexts).toEqual([record]));
      expect(held()?.prompt.trimEnd()).toBe(prompt.trimEnd());

      requests.length = 0;
      const fireClipboard = (type: "cut" | "paste", clipboardData: DataTransfer) =>
        act(() => {
          document
            .querySelector('[data-testid="composer-editor"]')!
            .dispatchEvent(
              new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }),
            );
        });
      const copied = new DataTransfer();
      await page.getByTestId("composer-editor").click();
      await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}");
      await fireClipboard("cut", copied);
      await rs.waitFor(() => expect(held()?.extensionContexts ?? []).toEqual([]));
      const fragment = copied.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME);
      expect(fragment).toContain(record.contextId);
      for (const value of [
        fragment,
        copied.getData("text/plain"),
        decodeURIComponent(copied.getData("text/html")),
      ]) {
        expect(value).not.toContain("recall 7");
        expect(value).not.toContain("private-key");
        expect(value).not.toContain("decisions/7");
      }
      await fireClipboard("paste", copied);
      await rs.waitFor(() => expect(held()?.extensionContexts).toHaveLength(1));
      const { prepared: _preview, ...unprepared } = record;
      const pasted = held()!.extensionContexts![0]!;
      expect(pasted).toEqual({ ...unprepared, contextId: expect.any(String) });
      // A new id proves the clipboard supplied it, not the draft's undo history.
      expect(pasted.contextId).not.toBe(record.contextId);
      expect(held()!.prompt).toContain(formatComposerContextReference(pasted));
      await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}");
      await fireClipboard("paste", copied);
      expect(held()?.extensionContexts).toEqual([pasted]);
      record = pasted;
      prompt = held()!.prompt;

      const [receipt] = rememberCopiedComposerAttachments(ENVIRONMENT_ID, new Map(), [record]);
      expect(copiedComposerPlugin(ENVIRONMENT_ID, receipt!)).toEqual(pasted);
      expect(copiedComposerPlugin(EnvironmentId.make("other"), receipt!)).toBeUndefined();
      expect(
        copiedComposerPlugin(ENVIRONMENT_ID, { ...receipt!, label: "changed" }),
      ).toBeUndefined();
      rememberCopiedComposerAttachments(ENVIRONMENT_ID, new Map(), [record]);
      expect(copiedComposerPlugin(ENVIRONMENT_ID, receipt!)).toBeUndefined();

      const elsewhere = { ...scope, threadId: ThreadId.make("other") };
      const pasteForeign = async (
        scopePolicy: PluginContextRecord["scopePolicy"],
        external = false,
      ) => {
        const foreign = {
          ...record,
          contextId: ComposerContextId.make(`foreign-${scopePolicy}`),
          label: `Foreign ${scopePolicy}`,
          scope: elsewhere,
          scopePolicy,
          prepared: { releaseId: "v1", text: "forged text", sources: record.sources },
        };
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", ` and ${formatComposerContextReference(foreign)}`);
        clipboardData.setData(
          COMPOSER_CONTEXT_CLIPBOARD_MIME,
          encodeComposerContextFragment({
            version: 1,
            source: { environmentId: ENVIRONMENT_ID },
            records: external
              ? [foreign]
              : rememberCopiedComposerAttachments(ENVIRONMENT_ID, new Map(), [foreign]),
          })!,
        );
        // A synthetic paste can outrun the editor's response to a native caret move.
        await act(() => {
          document
            .querySelector<TiptapEditorHTMLElement>('[data-testid="composer-editor"]')!
            .editor!.commands.focus("end");
        });
        await fireClipboard("paste", clipboardData);
        await rs.waitFor(() => expect(held()?.prompt).not.toBe(prompt));
        const result = held()!;
        await act(() => useComposerDraftStore.getState().setPrompt(target, prompt));
        await rs.waitFor(() => expect(held()?.extensionContexts).toEqual([record]));
        return result;
      };
      const external = await pasteForeign("retain", true);
      expect(external.extensionContexts).toEqual([record]);
      const blocked = await pasteForeign("block");
      expect(blocked.extensionContexts).toEqual([record]);
      expect(blocked.prompt).toContain("t3-context://v1/plugin/foreign-block");
      const removed = await pasteForeign("remove");
      expect(removed.extensionContexts).toEqual([record]);
      expect(removed.prompt).not.toContain("Foreign remove");
      const retained = await pasteForeign("retain");
      expect(retained.extensionContexts).toHaveLength(2);
      expect(retained.extensionContexts![1]).toMatchObject({ scope: elsewhere });
      expect(JSON.stringify(retained.extensionContexts)).not.toContain("forged text");

      const admit = (change: Partial<PluginContextRecord> = {}) =>
        admitPastedComposerContext(scope, { ...record, ...change });
      expect(admit()).not.toBeNull();
      expect(admit({ codecId: "missing", required: false })).toBeNull();
      for (const change of [
        { codecId: "missing" },
        { schemaVersion: 2 },
        { payload: "unreadable" },
        { scope: elsewhere },
      ])
        expect(admit(change)).toBeNull();
      await setSession({ ...owner, permissions: [AuthOrchestrationReadScope] });
      expect(admit()).toBeNull();
      await setSession(owner);
      expect(requests).toEqual([]);
    } else {
      await act(() => {
        useComposerDraftStore.getState().setPrompt(target, prompt);
        useComposerDraftStore.setState((state) => ({
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [key]: { ...state.draftsByThreadKey[key]!, extensionContexts: [record] },
          },
        }));
      });
    }
    const prepare = (change: Partial<PluginContextRecord> = {}, text = prompt) =>
      prepareInlineComposerContexts(
        scope,
        text,
        [{ ...record, ...change }],
        new AbortController().signal,
      );
    await setSession({ ...owner, permissions: [AuthOrchestrationReadScope] });
    await expect(prepare()).rejects.toThrow();
    await setSession(owner);
    for (const change of [
      { codecId: "missing" },
      { schemaVersion: 2 },
      { scope: { ...scope, threadId: ThreadId.make("other") } },
      { payload: "unreadable" },
    ])
      await expect(prepare(change)).rejects.toThrow();
    await expect(prepare({}, "The reference was removed")).rejects.toThrow();
    const optional = await prepare({ codecId: "missing", required: false });
    expect(JSON.stringify(optional.records)).not.toContain("private-key");
    expect(requests).toEqual([]);
    const reattach = (change: Partial<PluginContextRecord>) =>
      reattachInlineComposerContexts(
        scope,
        prompt,
        [{ ...record, ...change }],
        new AbortController().signal,
      );
    for (const change of [
      { scope: { ...scope, threadId: ThreadId.make("other") } },
      { sources: [{ sourceId: "decisions/8", sourceRevision: "r1" }] },
    ])
      await expect(reattach(change)).rejects.toThrow();
    revision = "r2";
    await send();
    await expect.element(page.getByText(/This context is no longer available/)).toBeVisible();
    await rs.waitFor(() => expect(held()).toMatchObject({ prompt, extensionContexts: [record] }));
    expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(false);
    await page.getByRole("button", { name: "Attach again" }).click();
    const sources = [{ sourceId: "decisions/7", sourceRevision: "r2" }];
    await rs.waitFor(() =>
      expect(held()).toMatchObject({
        prompt,
        extensionContexts: [{ contextId: record.contextId, sources }],
      }),
    );
    await expect.element(page.getByText("recall 7")).toBeVisible();
    expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(false);
    using uploads = holdAttachmentUploads();
    if (mode === "mixed") {
      const file = new File(["shot"], "shot.png", { type: "image/png" });
      await act(() => {
        useComposerDraftStore.getState().addImages(target, [
          {
            type: "image",
            id: "context-image",
            name: file.name,
            mimeType: file.type,
            sizeBytes: file.size,
            file,
            previewUrl: URL.createObjectURL(file),
          },
        ]);
      });
      prompt = held()!.prompt;
      requests.length = 0;
      await send();
      await rs.waitFor(() => expect(held()?.prompt ?? "").toBe(""));
      expect(requests).toEqual([]);
      await uploads.finish();
    } else {
      await send();
    }
    await rs.waitFor(() =>
      expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(true),
    );
    const sent = dispatchedCommands().find((c) => c.type === "message.dispatch");
    // The server refuses this mode while the thread is busy, so the context cannot wait there.
    expect(sent?.dispatchMode).toEqual({ type: "start_immediately" });
    expect(sent?.deliveryIntent).toBeUndefined();
    expect(sent).toMatchObject({
      text: prompt.trim(),
      context: {
        records: expect.arrayContaining([
          expect.objectContaining({
            kind: "plugin",
            contextId: record.contextId,
            payload: expect.objectContaining({
              scope,
              generation: "active",
              prepared: { releaseId: "v1", text: "recall 7", sources },
            }),
          }),
        ]),
      },
    });
    expect(JSON.stringify(sent)).not.toContain("private-key");
    await page.getByRole("button", { name: "Decision 7. Show details" }).click();
    await expect.element(page.getByText("recall 7", { exact: true })).toBeVisible();
    await expect.element(page.getByText("decisions/7 · r2", { exact: true })).toBeVisible();
    if (mode === "bare") {
      await act(() => useComposerDraftStore.getState().setPrompt(target, "Next draft"));
      await rejectPendingCommand("Not now.");
      await expect.element(page.getByText("Message not sent")).toBeVisible();
      using _text = rs.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      using copy = rs.spyOn(navigator.clipboard, "write").mockResolvedValue(undefined);
      const action = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]')!;
      expect(action.textContent).toBe("Copy message");
      await act(() => action.click());
      await rs.waitFor(() => expect(copy).toHaveBeenCalledOnce());
      const html = await (await copy.mock.calls[0]![0][0]!.getType("text/html")).text();
      expect(decodeURIComponent(html)).not.toMatch(/private-key|recall 7|decisions\/7/);
      const [reference] = decodeComposerContextClipboardHtml(html)!.records;
      const restored = copiedComposerPlugin(ENVIRONMENT_ID, reference!);
      expect(restored).toEqual({ ...record, sources });
      expect(held()?.prompt).toBe("Next draft");
    }
    return;
  }
  const draft = () => useComposerDraftStore.getState().getComposerDraft(target)?.extensionContext;
  const attach = async () => {
    await page.getByRole("button", { name: "Attach citation" }).click();
    await page.getByRole("searchbox", { name: "Attach citation" }).fill("invoice");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    const choice = page.getByRole("button", { name: "Decision 7", exact: true });
    await expect.element(choice).toBeVisible();
    expect(draft()).toBeUndefined();
    await choice.click();
    await expect.element(page.getByText("recall 7", { exact: true })).toBeVisible();
  };
  expect(requests).toEqual([]);
  await attach();
  expect(await retainedRead?.(lookup, "after-close")).toMatchObject({ ok: false });
  const selected = draft()!;
  expect(selected).toMatchObject({
    scope,
    source: { sourceId: "decisions/7", sourceRevision: "r1" },
  });
  const prepare = () => prepareComposerContext(scope, selected, new AbortController().signal);
  await setSession({ ...owner, permissions: [AuthOrchestrationOperateScope] });
  await expect(prepare()).rejects.toThrow();
  await setSession({ ...owner, permissions: [AuthOrchestrationReadScope] });
  await expect(prepare()).rejects.toThrow();
  await setSession({ ...owner, sessionId: AuthSessionId.make("other") });
  await expect(prepare()).rejects.toThrow();
  await setSession(owner);
  await act(() => publishFeaturePlugins([{ ...plugin, generation: "changed" }]));
  await expect.element(page.getByText(/This context is no longer available/)).toBeVisible();
  await expect(prepare()).rejects.toThrow();
  expect(requests.map((row) => row.input)).toEqual(["invoice", "private-key"]);
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  expect(draft()).toBeUndefined();
  await act(() => publishFeaturePlugins([plugin]));
  await attach();
  revision = "r2";
  await send();
  await expect.element(page.getByText(/This context is no longer available/)).toBeVisible();
  expect(draft()?.source.sourceRevision).toBe("r1");
  expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(false);
  revision = "r1";
  await send();
  await rs.waitFor(() =>
    expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(true),
  );
  const sent = dispatchedCommands().find((c) => c.type === "message.dispatch");
  expect(sent).toMatchObject({
    text: "recall 7",
    threadId: thread.id,
    context: {
      records: [
        {
          kind: "plugin",
          payload: { scope, releaseId: "v1", generation: "active", sources: [selected.source] },
        },
      ],
    },
  });
  expect(JSON.stringify(sent)).not.toContain("private-key");
  expect(
    requests.every(
      (row) =>
        row.pluginId === release.pluginId &&
        "threadId" in row.scope &&
        row.scope.threadId === thread.id,
    ),
  ).toBe(true);
  expect(draft()).toBeUndefined();
});

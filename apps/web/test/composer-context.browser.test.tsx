import { createMemoryHistory } from "@tanstack/react-router";
import {
  AuthSessionId,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  ComposerContextId,
  ThreadId,
  WS_METHODS,
  type PluginContextRecord,
  type PluginOperationInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { defineComposerContextCodec, type PluginSearchQuery } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { composerTargetKey, useComposerDraftStore } from "~/composerDraftStore";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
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
  threadWithHistory,
} from "./fakeEnvironment";
import { act, render } from "./render";
import {
  bindComposerContext,
  prepareComposerContext,
  prepareInlineComposerContexts,
  reattachInlineComposerContexts,
} from "~/components/chat/composerContextAction";
import { pressKeys } from "./browserActions";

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
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot owns this router.
    router: false,
  });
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
    const record: PluginContextRecord = {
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
    const prompt = mode === "mixed" ? `Compare ${reference} with the current code` : reference;
    const key = composerTargetKey(target);
    await act(() => {
      useComposerDraftStore.getState().setPrompt(target, prompt);
      useComposerDraftStore.setState((state) => ({
        draftsByThreadKey: {
          ...state.draftsByThreadKey,
          [key]: { ...state.draftsByThreadKey[key]!, extensionContexts: [record] },
        },
      }));
    });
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
    expect(useComposerDraftStore.getState().getComposerDraft(target)).toMatchObject({
      prompt,
      extensionContexts: [record],
    });
    expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(false);
    await page.getByRole("button", { name: "Attach again" }).click();
    const sources = [{ sourceId: "decisions/7", sourceRevision: "r2" }];
    await rs.waitFor(() =>
      expect(useComposerDraftStore.getState().getComposerDraft(target)).toMatchObject({
        prompt,
        extensionContexts: [{ ...record, sources }],
      }),
    );
    await expect.element(page.getByText("recall 7")).toBeVisible();
    expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(false);
    await send();
    await rs.waitFor(() =>
      expect(dispatchedCommands().some((c) => c.type === "message.dispatch")).toBe(true),
    );
    const sent = dispatchedCommands().find((c) => c.type === "message.dispatch");
    expect(sent).toMatchObject({
      text: prompt,
      context: {
        records: [
          {
            kind: "plugin",
            contextId: record.contextId,
            payload: {
              scope,
              generation: "active",
              prepared: { releaseId: "v1", text: "recall 7", sources },
            },
          },
        ],
      },
    });
    expect(JSON.stringify(sent)).not.toContain("private-key");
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

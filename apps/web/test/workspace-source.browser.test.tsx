import { RegistryContext } from "@effect/atom-react";
import { createMemoryHistory } from "@tanstack/react-router";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { PluginOperationInput } from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type {
  UiViewCompositionProps,
  UiViewProps,
  WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useState } from "react";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { WorkspaceResourceView } from "~/components/plugins/WorkspaceResourceView";
import { WorkspaceHostContext } from "~/components/plugins/workspaceHostContext";
import { createWorkspaceObservationOwner } from "~/components/plugins/workspaceObservations";
import { SettingsScopeProvider } from "~/components/settings/SettingsScopeContext";
import { SettingsSection } from "~/components/settings/settingsLayout";
import { initializeInstalledFeatures } from "~/federation/featurePlugins";
import { useRightPanelStore } from "~/rightPanelStore";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  PROJECT_ID as projectId,
  answerRpc,
  installFakeEnvironment,
  publishFeaturePlugins,
  threadWithHistory,
} from "./fakeEnvironment";
import { act, render } from "./render";
import { WorkspaceSourceActions } from "~/components/plugins/WorkspaceSourceActions";
import { pressKeys, accessibleName } from "./browserActions";
import { within } from "@testing-library/dom";

it("withholds saved bytes outside the exact checkout, admitted registration and live filesystem grant", async () => {
  const declaration = {
    kind: "view.contribution",
    surface: "file.preview.actions",
    localId: "file-preview",
    order: 0,
  } as const;
  function release(pluginId: string) {
    return {
      format: 1,
      pluginId,
      releaseId: "v1",
      ...uiHostCompatibility,
      contributions: [declaration],
      artifacts: { web: { entry: "/test/mf-manifest.json", expose: "./ui" } },
    } as const;
  }
  const admitted = release("example/admitted");
  const unavailable = release("example/unavailable");
  const ui = createComposerUiRegistry({
    format: 1,
    plugins: [admitted, unavailable].map((release) => ({ enabled: true, release })),
  });
  const displayed = rs.fn(({ data }: UiViewProps<"file.preview.actions">) => <p>{data.text}</p>);
  const withheld = rs.fn(() => <p>Unexpected view</p>);
  for (const [release, Component] of [
    [admitted, displayed],
    [unavailable, withheld],
  ] as const) {
    ui.register(release, {
      uiPlugin: {
        ...release,
        target: "web",
        contributions: [{ ...declaration, Component }],
      },
    });
  }
  expect(ui.getSnapshot().views).toHaveLength(2);
  using _ui = { [Symbol.dispose]: installUiComposition(ui) };
  const owner = threadWithHistory("source-owner", 1);
  const threadRef = { environmentId: ENVIRONMENT_ID, threadId: owner.id };
  using _environment = installFakeEnvironment([owner], {
    featurePlugins: [
      {
        pluginId: admitted.pluginId,
        releaseId: admitted.releaseId,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
        generation: "one",
        available: true,
        operations: [],
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${owner.id}`] }),
  );
  await router.load();
  await using app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(app.getByText("Answer 0 for source-owner.")).toBeVisible();
  const checkout = "/workspace/render";
  const otherCheckout = "/workspace/other";
  const path = "src/account.ts";
  const detail = environmentThreadDetails.stateAtom(threadRef);
  const original = appAtomRegistry.get(detail);
  const projection = Option.getOrThrow(original.data);
  const moveOwner = (worktreePath: string | null) =>
    appAtomRegistry.ensureNode(detail).setInitialValue({
      ...original,
      data: Option.some({ ...projection, thread: { ...projection.thread, worktreePath } }),
    });
  const at = (cwd: string) => (
    <RegistryContext value={appAtomRegistry}>
      <WorkspaceSourceActions
        threadRef={threadRef}
        projectId={projectId}
        cwd={cwd}
        savedFile={{
          relativePath: path,
          contents: cwd === checkout ? "Correct saved source" : "Other checkout",
          byteLength: cwd === checkout ? 20 : 14,
          truncated: false,
        }}
        revealLine={7}
        workspaceRevision="checkout-change"
      />
    </RegistryContext>
  );
  await using screen = await render(at(otherCheckout));
  expect(displayed).not.toHaveBeenCalled();
  expect(withheld).not.toHaveBeenCalled();

  await screen.rerender(at(checkout));
  await expect.element(screen.getByText("Correct saved source")).toBeVisible();
  expect(displayed.mock.lastCall?.[0]).toMatchObject({
    scope: { ...threadRef, projectId },
    data: {
      path,
      text: "Correct saved source",
      initialLine: 7,
      workspaceRevision: "checkout-change",
    },
  });
  expect(withheld).not.toHaveBeenCalled();

  await act(() => moveOwner(otherCheckout));
  await expect.element(screen.getByText("Correct saved source")).not.toBeAttached();
  await screen.rerender(at(otherCheckout));
  await expect.element(screen.getByText("Other checkout")).not.toBeAttached();
  await act(() => moveOwner(null));
  await screen.rerender(at(checkout));
  await expect.element(screen.getByText("Correct saved source")).toBeVisible();
  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const state = AsyncResult.getOrElse(appAtomRegistry.get(session), () => null);
  if (!state) throw new Error("Missing fixture session");
  // The registry outlives this test; later tests need the fixture's full grant back.
  using _session = {
    [Symbol.dispose]: () =>
      appAtomRegistry.ensureNode(session).setInitialValue(AsyncResult.success(state)),
  };
  await act(() =>
    appAtomRegistry.ensureNode(session).setInitialValue(
      AsyncResult.success({
        ...state,
        permissions: [AuthOrchestrationReadScope],
      }),
    ),
  );
  await expect.element(screen.getByText("Correct saved source")).not.toBeAttached();
});

it("composes admitted views at the real thread, settings and source entry points", async () => {
  await page.viewport(1360, 900);
  await getSyntaxHighlighterPromise("text");
  const declarations = [
    { kind: "view.contribution", surface: "timeline.message", localId: "message", order: 0 },
    { kind: "view.contribution", surface: "timeline.actions", localId: "actions", order: 1 },
    { kind: "view.contribution", surface: "sidebar.thread", localId: "sidebar", order: 2 },
    { kind: "view.contribution", surface: "thread.details", localId: "details", order: 3 },
    { kind: "view.contribution", surface: "thread.linked-items", localId: "links", order: 4 },
    { kind: "view.decorator", surface: "settings.section", localId: "settings", order: 5 },
    { kind: "view.decorator", surface: "file.preview", localId: "file-frame", order: 6 },
    { kind: "view.replacement", surface: "file.preview", localId: "file", order: 7 },
  ] as const;
  const release = (pluginId: string) =>
    ({
      format: 1,
      pluginId,
      releaseId: "v1",
      ...uiHostCompatibility,
      effectVersion: featureHostCompatibility.effectVersion,
      contributions: declarations,
      artifacts: {
        web: {
          entry: `/federation/installed/${"c".repeat(64)}/web/mf-manifest.json`,
          expose: "./ui",
        },
      },
    }) as const;
  const admitted = release("example/admitted");
  const unavailable = release("example/unavailable");
  const seen = rs.fn();
  const onSidebarAction = rs.fn();
  const read = defineFeatureOperation({
    localId: "read",
    scope: "thread",
    access: "read",
    version: "1",
    input: Schema.String,
    output: Schema.String,
    error: Schema.String,
  });
  const runtime = {
    pluginId: admitted.pluginId,
    releaseId: admitted.releaseId,
    hostApiVersion: featureHostCompatibility.hostApiVersion,
    generation: "one",
    available: true,
    operations: [
      { localId: read.localId, scope: read.scope, access: read.access, version: read.version },
    ],
  } as const;
  function FileView({ scope, data }: UiViewProps<"file.preview">) {
    const client = useFeatureClient();
    const [result, setResult] = useState<string | null>(null);
    const [crash, setCrash] = useState(false);
    if (crash) throw new Error("fixture view failed");
    return (
      <>
        <p>Replacement for {data.path}</p>
        <button
          type="button"
          onClick={async () => {
            const reply = await client.invoke(runtime, read, data.text, {
              scope: {
                environmentId: scope.environmentId!,
                projectId: scope.projectId!,
                threadId: scope.threadId!,
              },
            });
            setResult(reply.ok ? reply.value : reply.code);
          }}
        >
          Read scoped source
        </button>
        <button type="button" onClick={() => setCrash(true)}>
          Fail source view
        </button>
        {result && <p>{result}</p>}
      </>
    );
  }
  const composition = await initializeInstalledFeatures(
    { format: 1, plugins: [], selectedViews: { "file.preview": `${admitted.pluginId}/file` } },
    {
      format: 1,
      plugins: [admitted, unavailable].map((entry) => ({ enabled: true, release: entry })),
    },
    async (entry) => ({
      uiPlugin: {
        ...entry,
        target: "web",
        contributions: declarations.map((declaration) => ({
          ...declaration,
          Component(props: UiViewCompositionProps<(typeof declarations)[number]["surface"]>) {
            seen(entry.pluginId, props);
            if (
              declaration.kind === "view.replacement" &&
              props.surface === "file.preview" &&
              "path" in props.data
            )
              return <FileView surface="file.preview" scope={props.scope} data={props.data} />;
            if (declaration.kind === "view.decorator")
              return (
                <>
                  <p>
                    {props.surface === "settings.section"
                      ? "Settings decoration"
                      : "File decoration"}
                  </p>
                  <props.Original />
                </>
              );
            if (props.surface === "sidebar.thread" && "title" in props.data)
              return (
                <button type="button" onClick={onSidebarAction}>
                  Inspect {props.data.title}
                </button>
              );
            return <p>Extension {props.surface}</p>;
          },
        })),
      },
    }),
  );
  using _ui = { [Symbol.dispose]: composition.dispose };
  const uploaded = {
    type: "file",
    id: "view-attachment",
    name: "uploaded.txt",
    mimeType: "text/plain",
    sizeBytes: 15,
  } as const;
  const thread = threadWithHistory("view-owner", 1);
  const owner = {
    ...thread,
    items: thread.items.map((item) =>
      item.type === "user_message" ? { ...item, attachments: [uploaded] } : item,
    ),
  };
  const other = threadWithHistory("other-owner", 1);
  using _environment = installFakeEnvironment([owner, other], { featurePlugins: [runtime] });
  const path = "src/view.ts";
  const source = "Saved workspace bytes";
  const attachment = "Uploaded source bytes";
  using _read = answerRpc(WS_METHODS.projectsReadFile, (request: { relativePath: string }) =>
    Effect.succeed({
      relativePath: request.relativePath,
      contents: source,
      byteLength: source.length,
      truncated: false,
    }),
  );
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/fixture-view-attachment", expiresAt: 0 }),
  );
  const realFetch = globalThis.fetch;
  using _fetch = rs
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) =>
      String(input).endsWith("/fixture-view-attachment")
        ? Promise.resolve(new Response(attachment))
        : realFetch(input, init),
    );
  const calls: PluginOperationInput[] = [];
  using _operation = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    calls.push(input);
    return Effect.succeed({ requestId: input.requestId, value: `Scoped: ${input.input}` });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const initialRoute = `/${ENVIRONMENT_ID}/${owner.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [initialRoute] }));
  await router.load();
  // The app installs its own router, which is also how the sidebar and file panel navigate.
  await using app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(app.getByText("Answer 0 for view-owner.")).toBeVisible();
  await expect.element(app.getByText("Extension timeline.message").first()).toBeAttached();
  await app.getByRole("button", { name: "Inspect Thread other-owner" }).click();
  expect(onSidebarAction).toHaveBeenCalledTimes(1);
  expect(router.history.location.pathname).toBe(initialRoute);
  await pressKeys("{Enter}");
  expect(onSidebarAction).toHaveBeenCalledTimes(2);
  expect(router.history.location.pathname).toBe(initialRoute);
  const detailsToggle = app.getByRole("button", { name: "Toggle thread details panel" });
  if (
    within(app.container)
      .getByRole("button", { name: accessibleName("Toggle thread details panel", false) })
      .getAttribute("aria-pressed") !== "true"
  )
    await detailsToggle.click();
  await expect.element(page.getByText("Extension thread.details")).toBeAttached();
  const threadRef = { environmentId: ENVIRONMENT_ID, threadId: owner.id };
  const scope = { ...threadRef, projectId };
  await act(() => useRightPanelStore.getState().open(threadRef, "pull-requests"));
  await expect.element(app.getByText("Extension thread.linked-items")).toBeAttached();
  await expect.element(app.getByRole("button", { name: "Link pull request" })).toBeVisible();
  const settings = (deviceOnly: boolean) => (
    <RegistryContext value={appAtomRegistry}>
      <SettingsScopeProvider
        search={{ machine: ENVIRONMENT_ID }}
        onChange={() => {}}
        deviceOnly={deviceOnly}
      >
        <SettingsSection id="test-view-section" title="Fixture settings">
          <button type="button">Built-in settings control</button>
        </SettingsSection>
      </SettingsScopeProvider>
    </RegistryContext>
  );
  await using settingsView = await render(settings(false));
  await expect.element(settingsView.getByText("Settings decoration").first()).toBeAttached();
  await expect
    .element(settingsView.getByRole("button", { name: "Built-in settings control" }))
    .toBeEnabled();
  await settingsView.rerender(settings(true));
  await expect.element(settingsView.getByText("Settings decoration")).not.toBeAttached();
  const observations = rs.fn();
  const host = {
    scope,
    connection: {},
    canCapture: true,
    canReadFiles: true,
    canReadScreens: false,
    captures: createWorkspaceObservationOwner(scope),
    resourceAllowed: (resource: WorkspaceResource) => resource.threadId === owner.id,
  };
  const file = (allowed: boolean) => (
    <RegistryContext value={appAtomRegistry}>
      <WorkspaceHostContext value={{ ...host, resourceAllowed: () => allowed }}>
        <div className="flex h-60">
          <WorkspaceResourceView
            resource={{ ...threadRef, kind: "file", path, line: 1 }}
            live
            onObservationChange={observations}
          />
        </div>
      </WorkspaceHostContext>
    </RegistryContext>
  );
  await using workspace = await render(file(true));
  await expect.element(workspace.getByText(`Replacement for ${path}`)).toBeVisible();
  await expect.element(workspace.getByText("File decoration")).toBeVisible();
  expect(observations).toHaveBeenLastCalledWith(
    expect.objectContaining({
      resource: expect.objectContaining({ ...threadRef, kind: "file", path }),
    }),
  );
  await workspace.getByRole("button", { name: "Read scoped source" }).click();
  await expect.element(workspace.getByText(`Scoped: ${source}`)).toBeVisible();
  expect(calls.at(-1)?.scope).toEqual(scope);
  await workspace.rerender(file(false));
  expect(observations).toHaveBeenLastCalledWith(null);
  await expect.element(workspace.getByText(`Replacement for ${path}`)).not.toBeAttached();
  await workspace.rerender(file(true));
  await expect.element(workspace.getByText(`Replacement for ${path}`)).toBeVisible();

  await act(() =>
    useRightPanelStore.getState().openAttachment(threadRef, {
      ...uploaded,
      id: "unowned-attachment",
      name: "unowned.txt",
    }),
  );
  await expect
    .element(app.getByRole("button", { name: "Copy contents", exact: true }))
    .toBeEnabled();
  await expect.element(app.getByText("Replacement for unowned.txt")).not.toBeAttached();
  await app.getByRole("button", { name: "Preview uploaded.txt", exact: true }).click();
  await expect.element(app.getByText("Replacement for uploaded.txt")).toBeVisible();
  await app.getByRole("button", { name: "Read scoped source" }).click();
  await expect.element(app.getByText(`Scoped: ${attachment}`)).toBeVisible();
  expect(calls.at(-1)?.scope).toEqual(scope);
  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const state = AsyncResult.getOrElse(appAtomRegistry.get(session), () => null);
  if (!state) throw new Error("Missing fixture session");
  const setSession = (next: typeof state) =>
    appAtomRegistry.ensureNode(session).setInitialValue(AsyncResult.success(next));
  using _restore = { [Symbol.dispose]: () => setSession(state) };
  await act(() => setSession({ ...state, permissions: [AuthOrchestrationReadScope] }));
  await expect.element(workspace.getByText(`Replacement for ${path}`)).not.toBeAttached();
  await expect.element(app.getByText("Replacement for uploaded.txt")).toBeVisible();
  await act(() => setSession(state));
  await expect.element(workspace.getByText(`Replacement for ${path}`)).toBeVisible();

  await act(() => publishFeaturePlugins([{ ...runtime, releaseId: "different" }]));
  await expect.element(app.getByText("Replacement for uploaded.txt")).not.toBeAttached();
  await expect.element(workspace.getByText(`Replacement for ${path}`)).not.toBeAttached();
  await act(() => publishFeaturePlugins([runtime]));
  await expect.element(app.getByText("Replacement for uploaded.txt")).toBeVisible();

  await workspace.getByRole("button", { name: "Fail source view" }).click();
  await expect.element(workspace.getByText(source)).toBeVisible();
  await expect.element(workspace.getByText("File decoration")).toBeVisible();
  await expect.element(app.getByText(attachment)).toBeVisible();
  expect(composition.registry.getSnapshot().diagnostics).toContainEqual(
    expect.objectContaining({ contributionId: `${admitted.pluginId}/file`, stage: "render" }),
  );
  await act(() =>
    composition.registry.markUnavailable(admitted.pluginId, new Error("fixture unload")),
  );
  await expect.element(workspace.getByText("File decoration")).not.toBeAttached();
  await expect.element(workspace.getByText(source)).toBeVisible();

  for (const surface of [
    "timeline.message",
    "timeline.actions",
    "thread.details",
    "thread.linked-items",
    "file.preview",
  ]) {
    expect(seen).toHaveBeenCalledWith(
      admitted.pluginId,
      expect.objectContaining({ surface, scope }),
    );
  }
  expect(seen).toHaveBeenCalledWith(
    admitted.pluginId,
    expect.objectContaining({
      surface: "settings.section",
      scope: { environmentId: ENVIRONMENT_ID, projectId: null, threadId: null },
    }),
  );
  expect(seen.mock.calls.some(([pluginId]) => pluginId === unavailable.pluginId)).toBe(false);
});

import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { fileContextReference } from "~/lib/composerContextRecords";
import { isMacPlatform } from "~/lib/utils";
import { toFeatureUiRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { COMPOSER_LAYOUT_SLOTS } from "@t3tools/plugin-api/ui-release";
import type { ComposerIntent, UiPlugin } from "@t3tools/plugin-api/ui";
import { initializeInstalledFeatures } from "~/federation/featurePlugins";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  AuthOrchestrationOperateScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { NodeId, PlanId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PluginCatalog, PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  ComposerExtensionSurface,
  createComposerController,
  useComposerController,
  type ComposerActionButtonProps,
  type ComposerController,
  type ComposerSurfaceProps,
} from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import * as Effect from "effect/Effect";
import { Suspense, lazy, useLayoutEffect, useState, type ComponentType } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { AppRoot } from "~/AppRoot";
// Transform the real composer before the test's timeout starts.
import "~/components/ChatView";
import { draftFanoutSelectionsAtom, draftSendState } from "~/components/chat/chatViewSend";
import { ComposerControl } from "~/components/chat/ComposerControl";
import { ComposerExtensionSurface as HostComposerExtensionSurface } from "~/components/chat/ComposerExtensionSurface";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { installUiComposition } from "~/federation/uiComposition";
import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  type ComposerFileAttachment,
  composerTargetKey,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { environmentSession, readEnvironmentScope } from "~/state/session";
import { chooseAudioDestination } from "~/speech/voiceConsent";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  publishFakeThreads,
  publishFeaturePlugins,
  rejectPendingCommand,
  threadWithHistory,
  threadWithPolicyApproval,
  withRequest,
  makeServerConfig,
  publishServerConfig,
} from "./fakeEnvironment";
import { openApp } from "./openApp";
import { createTestFederationHost } from "./federationHost";
import { composerLayoutRelease, draftActionRelease } from "./uiReleases.ts";
import { act, render } from "./render";
import { within } from "@testing-library/dom";
import { pressKeys, asLocator } from "./browserActions";
import { commands as commands2 } from "@rstest/browser";

function acceptAttachmentUploads(): Disposable {
  let upload = 0;
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({
      attachmentId: ++upload === 1 ? "composer-ui-image" : `composer-ui-image-${upload}`,
      relativeUrl: "/upload",
      expiresAt: 0,
    }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/composer-ui-image", expiresAt: 0 }),
  );
  const status = rs.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = rs.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]() {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

function SuspenseActionButton(props: ComposerActionButtonProps) {
  return <ComposerControl {...props} />;
}

function ResolvedComposerFooter({ Original }: ComposerSurfaceProps) {
  const { snapshot } = useComposerController();
  return (
    <div data-testid="resolved-composer-footer">
      {snapshot.text}
      <Original />
    </div>
  );
}

it("contains a suspended contribution and resumes it against the retained composer controller", async () => {
  const pending = Promise.withResolvers<{ default: ComponentType<ComposerSurfaceProps> }>();
  const LazyFooter = lazy(() => pending.promise);
  const Footer = (props: ComposerSurfaceProps) => <LazyFooter {...props} />;
  const release: UiPluginRelease = {
    ...composerLayoutRelease,
    contributions: [
      { localId: "pending", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
    ],
  };
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release }],
    selectedReplacement: `${release.pluginId}/pending`,
  });
  registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [{ localId: "pending", kind: "replacement", Component: Footer }],
    },
  });
  const owner = createComposerController(
    {
      environmentId: "suspense-environment",
      projectId: "project-a",
      threadId: "suspense-thread",
      draftKey: "suspense-draft",
      revision: 0,
      text: "Retained draft",
      attachmentCount: 1,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default",
      modelSelection: null,
      availableModels: [],
    },
    {
      appendText: () => false,
      replaceText: () => false,
      requestSubmit: () => false,
      requestInteractionMode: () => false,
      requestModelSelection: () => false,
    },
  );
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      registry.dispose();
    },
  };
  await using screen = await render(
    <Suspense fallback={<div data-testid="outer-loading">Loading application</div>}>
      <ComposerControl onClick={() => {}}>Host Send</ComposerControl>
      <ComposerExtensionSurface
        registry={registry}
        controller={owner.controller}
        ActionButton={SuspenseActionButton}
      >
        <span data-testid="retained-host-controls">Host controls</span>
      </ComposerExtensionSurface>
    </Suspense>,
    // The public composition boundary needs no router or application connection.
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "Host Send" })).toBeVisible();
  await expect.element(screen.getByTestId("retained-host-controls")).toBeVisible();
  await expect.element(screen.getByTestId("outer-loading")).not.toBeAttached();
  await act(() =>
    owner.publish({ ...owner.controller.getSnapshot(), text: "Edited while waiting", revision: 1 }),
  );
  await act(() => pending.resolve({ default: ResolvedComposerFooter }));
  await expect
    .element(screen.getByTestId("resolved-composer-footer"))
    .toContainText(/^Edited while waiting/);
  await expect.element(screen.getByTestId("retained-host-controls")).toBeVisible();
});

it.each(["pending", "cancelled"] as const)(
  "offers composer Stop only for unsettled work after the parent run ends (%s)",
  async (status) => {
    const thread = threadWithPolicyApproval(`held-review-${status}`, status);
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, {
      // AppRoot owns the real router.
      router: false,
    });
    const card = screen.getByRole("region", {
      name: status === "pending" ? "Approval requested" : "Cancelled",
      exact: true,
    });
    await expect.element(card.getByText("Approve this request.", { exact: true })).toBeVisible();
    const stop = screen.getByRole("button", { name: "Stop generation", exact: true });
    if (status === "cancelled") {
      await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
      await expect.element(stop).not.toBeAttached();
      return;
    }
    await expect.element(card.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
    await expect.element(card.getByRole("button", { name: "Decline", exact: true })).toBeEnabled();
    await stop.click();
    await rs.waitFor(() =>
      expect(dispatchedCommands().filter((command) => command.type === "thread.stop")).toEqual([
        expect.objectContaining({ threadId: thread.id }),
      ]),
    );
  },
);

it("dispatches only the files left attached after a plugin replaces the draft text", async () => {
  using plugin = installChoicePlugin();
  const thread = threadWithHistory("composer-plugin-file-replacement", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
  });
  using _uploads = acceptAttachmentUploads();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const makeFile = (id: string): ComposerFileAttachment => ({
    type: "file",
    id,
    name: `${id}.txt`,
    mimeType: "text/plain",
    sizeBytes: 3,
    file: new File(["abc"], `${id}.txt`, { type: "text/plain" }),
  });
  const removed = makeFile("removed");
  const retained = makeFile("retained");
  const standalone = makeFile("standalone");
  const removedReference = formatInlineContextReference(fileContextReference(removed));
  const retainedReference = formatInlineContextReference(fileContextReference(retained));
  const store = useComposerDraftStore.getState();
  store.addFiles(target, [removed, retained, standalone]);
  store.setPrompt(target, `Read ${removedReference} ${retainedReference} ${retainedReference}`);
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });
  const controller = await plugin.controller(thread.id);
  await rs.waitFor(() =>
    expect(controller.getSnapshot()).toMatchObject({ canEdit: true, attachmentCount: 3 }),
  );
  const editedText = `Read ${retainedReference}`;
  await act(() => {
    expect(controller.actions.replaceText(editedText)).toBe(true);
  });
  expect(controller.getSnapshot()).toMatchObject({ text: editedText, attachmentCount: 2 });
  expect(store.getComposerDraft(target)?.files.map((file) => file.id)).toEqual([
    retained.id,
    standalone.id,
  ]);
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await rs.waitFor(() => {
    const dispatch = dispatchedCommands().find((command) => command.type === "message.dispatch");
    expect(dispatch).toMatchObject({ text: editedText });
    if (dispatch?.type !== "message.dispatch") throw new Error("Expected message dispatch");
    expect(dispatch.attachments.map((attachment) => attachment.name)).toEqual([
      retained.name,
      standalone.name,
    ]);
    expect(dispatch.context?.records).toEqual([
      expect.objectContaining({
        kind: "file",
        contextId: fileContextReference(retained).contextId,
      }),
      expect.objectContaining({
        kind: "file",
        contextId: fileContextReference(standalone).contextId,
      }),
    ]);
    const projected = projectComposerContextForProvider({
      text: dispatch.text,
      records: dispatch.context?.records ?? [],
    });
    expect(projected).toContain("retained.txt");
    expect(projected).not.toMatch(/removed\.txt|standalone\.txt|unavailable="true"/);
  });
});

it("uses the built-in editor for structured drafts and when the selected editor unloads", async () => {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    selectedEditor: "t3/composer-layout/plain-editor",
    plugins: [{ enabled: true, release: composerLayoutRelease }],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("composer-editor-replacement", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });

  const editor = page.getByTestId("federated-plain-editor");
  const builtIn = page.getByTestId("composer-editor");
  const submit = page.getByRole("button", { name: "Submit message", exact: true });
  await expect.element(editor).toBeVisible();
  await expect.element(builtIn).not.toBeAttached();
  await editor.fill("Review [README.md](./README.md) ");
  await expect.element(builtIn).toContainText("Review README.md");
  await expect.element(editor).not.toBeAttached();

  await act(() => within(document.body).getByTestId("composer-editor").focus());
  await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}");
  await commands2.sendCdp("Input.insertText", { text: "Keep this" });
  await expect.element(editor).toHaveValue("Keep this");
  await editor.fill("Keep this draft");
  await expect.element(editor).toHaveValue("Keep this draft");
  await expect.element(submit).toBeEnabled();
  await act(() => installed.dispose());
  await expect.element(builtIn).toContainText("Keep this draft");
  await expect.element(editor).not.toBeAttached();

  await submit.click();
  await rs.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([
      expect.objectContaining({ text: "Keep this draft", attachments: [] }),
    ]),
  );
});

it("composes independent UI artifacts around the real composer without replacing its draft or send owner", async () => {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    selectedReplacement: "t3/composer-layout/compact",
    plugins: [
      { enabled: true, release: composerLayoutRelease },
      { enabled: true, release: draftActionRelease },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("composer-federation", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  const layout = page.getByTestId("federated-composer-layout");
  await expect.element(layout).toBeVisible();
  await expect.element(page.getByTestId("federated-composer-compact")).toBeVisible();
  expect(
    getComputedStyle(within(document.body).getByTestId("federated-composer-layout")).display,
  ).toBe("inline-flex");
  await page.getByRole("button", { name: "Insert fixture draft", exact: true }).click();
  await expect.element(editor).toContainText("Federated draft action");
  await expect
    .element(page.getByTestId("federated-composer-summary"))
    .toContainText("22 characters · 0 attachments");

  await asLocator(editor).click();
  await pressKeys("{End}");
  await commands2.sendCdp("Input.insertText", { text: " [fixture-block]" });
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  const validation = page.getByText("Remove [fixture-block] before sending this fixture draft.", {
    exact: true,
  });
  await expect.element(validation).toBeVisible();
  const messages = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");
  expect(messages()).toHaveLength(0);
  await asLocator(editor).click();
  await editor.press(isMacPlatform(navigator.platform) ? "Meta+ArrowDown" : "Control+End");
  await commands2.sendCdp("Input.insertText", { text: " keyboard" });
  await expect.element(editor).toContainText("Federated draft action [fixture-block] keyboard");
  await expect.element(validation).not.toBeAttached();
  await pressKeys("{Enter}");
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);
  await expect.element(editor).toContainText(/\[fixture-block\]/);

  await asLocator(editor).click();
  await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}");
  await commands2.sendCdp("Input.insertText", { text: "Retained draft" });
  await expect.element(editor).toContainText("Retained draft");
  using _uploads = acceptAttachmentUploads();
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    ),
    (char) => char.charCodeAt(0),
  );
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([bytes], "retained.png", { type: "image/png" }));
  within(document.body)
    .getByTestId("composer-editor")
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "retained.png" })).toBeVisible();
  await expect
    .element(page.getByTestId("federated-composer-summary"))
    .toContainText(/^\d+ characters · 1 attachments$/);
  await pressKeys("{End}");
  await commands2.sendCdp("Input.insertText", { text: " [fixture-crash] [fixture-block]" });
  await expect.element(layout).not.toBeAttached();
  await expect
    .element(editor)
    .toContainText(/Retained draft[\s\S]*\[fixture-crash\] \[fixture-block\]/);
  await expect.element(page.getByRole("img", { name: "retained.png" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Insert fixture draft", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);

  // Focus the editor itself; clicking its center can open the inline image preview.
  await act(() => within(document.body).getByTestId("composer-editor").focus());
  await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}");
  await commands2.sendCdp("Input.insertText", { text: "Approved federated draft" });
  await page.getByRole("button", { name: "Remove retained.png", exact: true }).click();
  await expect.element(page.getByRole("img", { name: "retained.png" })).not.toBeAttached();
  await expect.element(editor).toContainText("Approved federated draft");
  await expect.element(validation).not.toBeAttached();
  await asLocator(editor).click();
  await pressKeys("{Enter}");
  await rs.waitFor(() => expect(messages()).toHaveLength(1));
  expect(messages()[0]).toMatchObject({ text: "Approved federated draft", attachments: [] });
});

function RetainedLayout({ parts }: ComposerSurfaceProps) {
  const [incomplete, setIncomplete] = useState(false);
  return (
    <div data-testid="retained-composer-layout">
      <button type="button" onClick={() => setIncomplete(true)}>
        Omit submit controls
      </button>
      <parts.ModelControls />
      <parts.ContextItems />
      <parts.Attachments />
      <parts.Editor />
      <parts.Toolbar />
      {!incomplete && <parts.SubmitControls />}
      <parts.Footer />
    </div>
  );
}

async function installRetainedComposer() {
  const pluginId = "example/retained-composer";
  const releaseId = "v1";
  const entry = `/federation/installed/${"a".repeat(64)}/web/mf-manifest.json`;
  const release = toFeatureUiRelease({
    format: 29,
    operations: [],
    pluginId,
    releaseId,
    ...featureHostCompatibility,
    artifacts: {
      node: { entry: "file:///composer-test/mf-manifest.json", expose: "./feature" },
      web: { entry, expose: "./ui" },
    },
    contributions: [
      { kind: "composer.layout", localId: "layout", slots: COMPOSER_LAYOUT_SLOTS, order: 0 },
      {
        kind: "composer.intent.prepare",
        localId: "prepare",
        fields: ["text", "dispatchMode"],
        order: 1,
      },
      { kind: "composer.intent.validate", localId: "policy", order: 2 },
    ],
  });
  const prepare = rs.fn(({ snapshot }: ComposerIntent) => ({
    text: `Prepared: ${snapshot.text}`,
    dispatchMode: "queue" as const,
  }));
  const validate = rs.fn(({ snapshot }: ComposerIntent) =>
    snapshot.text.startsWith("Prepared: ") && !snapshot.text.includes("[reject]")
      ? { decision: "allow" as const }
      : { decision: "reject" as const, message: "Fixture declined the prepared message." },
  );
  const installed = await initializeInstalledFeatures(
    { format: 1, plugins: [], selectedLayout: `${pluginId}/layout` },
    {
      format: 1,
      plugins: [
        {
          enabled: true,
          release: { ...release, effectVersion: featureHostCompatibility.effectVersion },
        },
      ],
    },
    async () => ({
      uiPlugin: {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "web",
        contributions: [
          { kind: "composer.layout", localId: "layout", Component: RetainedLayout },
          { kind: "composer.intent.prepare", localId: "prepare", prepare },
          { kind: "composer.intent.validate", localId: "policy", validate },
        ],
      } satisfies UiPlugin,
    }),
  );
  const admitted = {
    pluginId,
    releaseId,
    hostApiVersion: featureHostCompatibility.hostApiVersion,
    generation: "one",
    available: true,
    operations: [],
  };
  return { installed, admitted, prepare, validate, [Symbol.dispose]: () => installed.dispose() };
}

it("uses admitted layout parts and prepares the actual send without replacing the retained draft", async () => {
  using fixture = await installRetainedComposer();
  const { installed, admitted, prepare, validate } = fixture;
  const thread = threadWithHistory("retained-composer", 1);
  let rejectDispatch = true;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => rejectDispatch && command.type === "message.dispatch",
    featurePlugins: [{ ...admitted, releaseId: "wrong-release" }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using app = await render(<AppRoot router={router} />, { router: false });
  const layout = app.getByTestId("retained-composer-layout");
  const editor = app.getByTestId("composer-editor");
  const submit = app.getByRole("button", { name: "Submit message", exact: true });
  const sent = () => dispatchedCommands().filter((command) => command.type === "message.dispatch");
  const write = async (text: string) => {
    await editor.click();
    await pressKeys("{ControlOrMeta>}a{/ControlOrMeta}");
    await commands2.sendCdp("Input.insertText", { text });
    await expect.element(editor).toContainText(text);
  };

  await expect.element(editor).toBeVisible();
  await expect.element(layout).not.toBeAttached();
  await act(() => publishFeaturePlugins([admitted]));
  await expect.element(layout).toBeVisible();
  await write("Keep [reject]");
  await submit.click();
  await expect
    .element(app.getByText("Fixture declined the prepared message.", { exact: true }))
    .toBeVisible();
  expect(validate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      dispatchMode: "queue",
      snapshot: expect.objectContaining({ text: "Prepared: Keep [reject]", threadId: thread.id }),
    }),
  );
  expect(sent()).toEqual([]);
  await expect.element(editor).toContainText("Keep [reject]");

  await write("Keep the original");
  using _uploads = acceptAttachmentUploads();
  const clipboard = new DataTransfer();
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    ),
    (character) => character.charCodeAt(0),
  );
  clipboard.items.add(new File([png], "layout.png", { type: "image/png" }));
  within(app.container)
    .getByTestId("composer-editor")
    .dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: clipboard,
        bubbles: true,
        cancelable: true,
      }),
    );
  const image = app.getByRole("img", { name: "layout.png" });
  await expect.element(image).toBeVisible();
  await act(() => publishFeaturePlugins([{ ...admitted, releaseId: "wrong-release" }]));
  await expect.element(layout).not.toBeAttached();
  await expect.element(editor).toContainText(/^Keep the original/);
  await expect.element(image).toBeVisible();
  await act(() => publishFeaturePlugins([admitted]));
  await expect.element(layout).toBeVisible();
  await app.getByRole("button", { name: "Omit submit controls", exact: true }).click();
  await expect.element(layout).not.toBeAttached();
  await expect.element(editor).toContainText(/^Keep the original/);
  await expect.element(image).toBeVisible();
  await submit.click();
  await rs.waitFor(() =>
    expect(sent()).toEqual([
      expect.objectContaining({
        text: expect.stringMatching(/^Prepared: Keep the original/),
        dispatchMode: { type: "queue_after_active" },
        attachments: [expect.objectContaining({ name: "layout.png" })],
        modelSelection: thread.modelSelection,
      }),
    ]),
  );
  await act(() => rejectPendingCommand("Fixture refused the dispatch."));
  await expect.element(editor).toContainText(/^Keep the original/);
  await expect.element(image).toBeVisible();

  await act(() => installed.dispose());
  rejectDispatch = false;
  await submit.click();
  await rs.waitFor(() => {
    const [prepared, fallback] = sent();
    expect(fallback).toMatchObject({
      text: prepared?.text.replace(/^Prepared: /, ""),
      attachments: [expect.objectContaining({ name: "layout.png" })],
    });
  });
  expect(prepare).toHaveBeenCalledTimes(2);
});

const dispatches = () =>
  dispatchedCommands().filter((command) => command.type === "message.dispatch");

it.each([
  "send",
  "new draft",
  "dispatch refused",
  "generation changed",
  "project changed",
] as const)(
  "settles the prepared image send against the original draft after navigation (%s)",
  async (outcome) => {
    using fixture = await installRetainedComposer();
    const { admitted, prepare, validate } = fixture;
    const label = outcome.replaceAll(" ", "-");
    const original = threadWithHistory(`image-source-${label}`, 1);
    const originalRef = scopeThreadRef(ENVIRONMENT_ID, original.id);
    const other = threadWithHistory(`image-other-${label}`, 1);
    const otherRef = scopeThreadRef(ENVIRONMENT_ID, other.id);
    const isDraft = outcome === "new draft";
    const draftId = DraftId.make("prepared-image-draft");
    const newProject = ProjectId.make("image-project-reassigned");
    using _environment = installFakeEnvironment(isDraft ? [other] : [original, other], {
      acceptCommands: true,
      holdCommand: (command) =>
        outcome === "dispatch refused" && command.type === "message.dispatch",
      featurePlugins: [admitted],
      extraProjects: [{ id: newProject, title: "Reassigned project" }],
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    if (isDraft) {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: original.id,
        });
    }
    const launches: OrchestrationV2ThreadLaunchInput[] = [];
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
      launches.push(input);
      return Effect.never;
    });
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [isDraft ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${original.id}`],
      }),
    );
    await router.load();
    await using app = await render(<AppRoot router={router} />, { router: false });
    using _uploads = acceptAttachmentUploads();
    const compression = Promise.withResolvers<void>();
    const compressionStarted = Promise.withResolvers<void>();
    const post = Worker.prototype.postMessage;
    using _worker = rs.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      message: { task?: { kind?: string; file?: File } },
      options?: StructuredSerializeOptions,
    ) {
      if (message.task?.kind === "fit" && message.task.file?.name === "held.png") {
        compressionStarted.resolve();
        void compression.promise.then(() => post.call(this, message, options));
      } else {
        post.call(this, message, options);
      }
    });
    using _gate = { [Symbol.dispose]: () => compression.resolve() };
    const editor = app.getByTestId("composer-editor");
    await expect.element(app.getByTestId("retained-composer-layout")).toBeVisible();
    await editor.click();
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      ),
      (character) => character.charCodeAt(0),
    );
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([png], "held.png", { type: "image/png" }));
    within(app.container)
      .getByTestId("composer-editor")
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await compressionStarted.promise;
    await pressKeys("Original image prompt{Enter}");
    await expect.element(app.getByText("Sending once image is ready")).toBeVisible();
    expect(prepare).not.toHaveBeenCalled();

    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(app.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
    await editor.click();
    await pressKeys("Keep the destination draft");
    if (outcome === "generation changed") {
      await act(() => publishFeaturePlugins([{ ...admitted, generation: "two" }]));
    }
    if (outcome === "project changed") {
      await act(() => publishFakeThreads([{ ...original, projectId: newProject }, other]));
      await rs.waitFor(() => expect(readThreadShell(originalRef)?.projectId).toBe(newProject));
    }
    compression.resolve();

    const expectedMessage = {
      text: "Prepared: Original image prompt",
      attachments: [expect.objectContaining({ name: "held.png", id: "composer-ui-image" })],
    };
    if (outcome === "send" || outcome === "dispatch refused" || isDraft) {
      await rs.waitFor(() => {
        if (isDraft) {
          expect(launches).toEqual([
            expect.objectContaining({
              threadId: original.id,
              projectId: PROJECT_ID,
              initialMessage: expect.objectContaining(expectedMessage),
            }),
          ]);
          expect(dispatches()).toEqual([]);
        } else {
          expect(dispatches()).toEqual([
            expect.objectContaining({
              ...expectedMessage,
              threadId: original.id,
              dispatchMode: { type: "queue_after_active" },
            }),
          ]);
        }
      });
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(validate).toHaveBeenCalledTimes(1);
      expect(validate).toHaveBeenCalledWith(
        expect.objectContaining({
          dispatchMode: "queue",
          snapshot: expect.objectContaining({
            text: "Prepared: Original image prompt",
            attachmentCount: 1,
            threadId: original.id,
            projectId: PROJECT_ID,
          }),
        }),
      );
    } else {
      expect(dispatches()).toEqual([]);
      expect(prepare).not.toHaveBeenCalled();
    }
    if (outcome !== "send" && !isDraft) {
      if (outcome === "dispatch refused") {
        await act(() => rejectPendingCommand("Image dispatch refused by fixture."));
      }
      await router.navigate({ to: `/${ENVIRONMENT_ID}/${original.id}` });
      const notice =
        outcome === "dispatch refused"
          ? "Image dispatch refused by fixture."
          : /Draft changed while preparing this message/;
      await expect.element(app.getByText(notice)).toBeVisible();
      expect(readComposerDraftPrompt(originalRef)).toBe("Original image prompt");
      await expect.element(app.getByRole("img", { name: "held.png" })).toBeVisible();
      expect(dispatches()).toHaveLength(outcome === "dispatch refused" ? 1 : 0);
      expect(prepare).toHaveBeenCalledTimes(outcome === "dispatch refused" ? 1 : 0);
    }
    expect(readComposerDraftPrompt(otherRef)).toBe("Keep the destination draft");
  },
);

it.each(["send", "validation refusal", "unload"] as const)(
  "finishes queued dictation in its original composer after navigation (%s)",
  async (outcome) => {
    using fixture = await installRetainedComposer();
    const { installed, admitted, prepare, validate } = fixture;
    const label = outcome.replaceAll(" ", "-");
    const original = threadWithHistory(`voice-source-${label}`, 1);
    const other = threadWithHistory(`voice-other-${label}`, 1);
    using _environment = installFakeEnvironment([original, other], {
      acceptCommands: true,
      featurePlugins: [admitted],
      voiceTranscription: true,
    });
    chooseAudioDestination({ kind: "environment", environmentId: ENVIRONMENT_ID });
    using _consent = { [Symbol.dispose]: () => chooseAudioDestination(null) };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const transcription = Promise.withResolvers<string>();
    const requested = Promise.withResolvers<void>();
    const fetch = globalThis.fetch;
    using _speech = rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname === "/api/voice/status") {
        return Response.json({
          supported: true,
          state: "ready",
          modelId: "fixture-model",
          model: "Fixture",
          size: 1,
          supportsStreaming: false,
          supportsTranslation: false,
          acceleration: "auto",
          benchmarkTier: "accelerated",
          modelUnloadTimeout: "min_15",
          gpuDevices: [],
        });
      }
      if (url.pathname === "/api/voice/transcribe") {
        requested.resolve();
        return Response.json({ text: await transcription.promise });
      }
      return fetch(input, init);
    });
    using _transcript = { [Symbol.dispose]: () => transcription.resolve("") };
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${original.id}`] }),
    );
    await router.load();
    await using app = await render(<AppRoot router={router} />, { router: false });
    const audio = new AudioContext();
    const oscillator = audio.createOscillator();
    const generated = audio.createMediaStreamDestination();
    oscillator.connect(generated);
    oscillator.start();
    using _audio = {
      [Symbol.dispose]: () => {
        oscillator.stop();
        void audio.close();
      },
    };
    using _microphone = rs.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(() => {
      void audio.resume();
      return Promise.resolve(generated.stream);
    });
    const editor = app.getByTestId("composer-editor");
    const start = app.getByRole("button", { name: "Start voice input", exact: true });
    await expect.element(app.getByTestId("retained-composer-layout")).toBeVisible();
    await start.click();
    const stop = app.getByRole("button", { name: "Stop voice input", exact: true });
    await expect.element(stop).toBeVisible();
    await stop.click();
    await requested.promise;
    await app.getByRole("button", { name: "Submit message", exact: true }).click();
    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(app.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
    await editor.click();
    await pressKeys("Keep the other voice draft");
    if (outcome === "unload") await act(() => installed.dispose());
    const transcript = outcome === "validation refusal" ? "Dictated [reject]" : "Dictated request";
    await act(() => transcription.resolve(transcript));
    const originalRef = scopeThreadRef(ENVIRONMENT_ID, original.id);

    if (outcome === "send") {
      await rs.waitFor(() =>
        expect(dispatches()).toEqual([
          expect.objectContaining({
            threadId: original.id,
            text: "Prepared: Dictated request",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          }),
        ]),
      );
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(validate).toHaveBeenCalledTimes(1);
    } else {
      const notice =
        outcome === "unload"
          ? /Draft changed while preparing this message/
          : "Fixture declined the prepared message.";
      await router.navigate({ to: `/${ENVIRONMENT_ID}/${original.id}` });
      await expect.element(app.getByText(notice)).toBeVisible();
      expect(dispatches()).toEqual([]);
      expect(readComposerDraftPrompt(originalRef)).toBe(transcript);
      expect(prepare).toHaveBeenCalledTimes(outcome === "unload" ? 0 : 1);
      expect(validate).toHaveBeenCalledTimes(outcome === "unload" ? 0 : 1);
    }
    expect(readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, other.id))).toBe(
      "Keep the other voice draft",
    );
  },
);

/** Mounts a toolbar contribution and hands back the leased controller it was given. */
function installChoicePlugin() {
  const release: UiPluginRelease = {
    ...composerLayoutRelease,
    pluginId: "example/composer-choices",
    contributions: [{ localId: "choices", kind: "toolbar", order: 0 }],
  };
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  let current: ComposerController | undefined;
  function Choices() {
    const { controller } = useComposerController();
    useLayoutEffect(() => {
      current = controller;
    }, [controller]);
    return null;
  }
  const unregister = registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [{ localId: "choices", kind: "toolbar", Component: Choices }],
    },
  });
  const uninstall = installUiComposition(registry);
  return {
    /** The controller for `threadId`, or whichever is mounted. */
    controller: (threadId?: ThreadId) =>
      rs.waitUntil(() =>
        threadId === undefined || current?.getSnapshot().threadId === threadId
          ? current
          : undefined,
      ),
    unregister,
    [Symbol.dispose]: uninstall,
  };
}

const planMode = {
  ...DEFAULT_CLIENT_SETTINGS,
  onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  planModeEnabled: true,
};
const pluginModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };

it.each(["mode", "model"] as const)(
  "a plugin does not submit a returned message with another window's %s after choosing its own",
  async (choice) => {
    using plugin = installChoicePlugin();
    const thread = threadWithHistory(`plugin-returned-${choice}`, 1);
    using _environment = installFakeEnvironment([thread], {
      acceptCommands: true,
      holdCommand: ({ type }) => type === "message.dispatch" && dispatches().length === 1,
    });
    __setClientSettingsForTests(planMode);
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    const store = useComposerDraftStore.getState();
    const own = { ...pluginModel, model: "gpt-5.4" };
    store.setModelSelection(threadRef, own, { explicit: true });
    store.setInteractionMode(threadRef, "default");
    store.setPrompt(threadRef, "Do the work");
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const controller = await plugin.controller();
    await rs.waitFor(() => expect(controller.getSnapshot().canSubmit).toBe(true));
    expect(controller.actions.requestSubmit()).toBe(true);
    await rs.waitFor(() => expect(dispatches()).toHaveLength(1));
    await rejectPendingCommand("Not now.");
    await rs.waitFor(() => expect(controller.getSnapshot().text).toBe("Do the work"));

    window.dispatchEvent(new Event("beforeunload"));
    const other: typeof import("~/composerDraftStore") =
      // @ts-expect-error A separate module is a second window over the same storage.
      await import("~/composerDraftStore?window=plugin-returned");
    const [saved] = other.selectSavedSends(threadRef)(other.useComposerDraftStore.getState());
    // At once, also when the test before this one has just typed.
    other.returnSavedSend(other.savedSendId(saved!), true);
    const there = other.useComposerDraftStore.getState();
    if (choice === "mode") there.setInteractionMode(threadRef, "plan");
    else there.setModelSelection(threadRef, pluginModel, { explicit: true });
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    await rs.waitFor(() =>
      expect(controller.getSnapshot()).toMatchObject(
        choice === "mode" ? { interactionMode: "plan" } : { modelSelection: pluginModel },
      ),
    );

    // This thread's own draft already has these, so only the message changes.
    const choose = () =>
      choice === "mode"
        ? controller.actions.requestInteractionMode("default")
        : controller.actions.requestModelSelection(own);
    await act(() => {
      expect(choose()).toBe(true);
      expect(controller.actions.requestSubmit()).toBe(false);
    });
    await rs.waitFor(() => expect(controller.actions.requestSubmit()).toBe(true));
    await rs.waitFor(() => expect(dispatches()).toHaveLength(2));
    expect(dispatches()[1]).toMatchObject({ modelSelection: own });
    expect(
      dispatchedCommands().filter((command) => command.type === "thread.interaction-mode.set"),
    ).toEqual([]);
  },
);

it("a plugin's choices and submit leave a message on the card as it was", async () => {
  using plugin = installChoicePlugin();
  const thread = threadWithHistory("plugin-beside-card", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: ({ type }) => type === "message.dispatch" && dispatches().length === 1,
  });
  __setClientSettingsForTests(planMode);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const store = useComposerDraftStore.getState();
  store.setModelSelection(threadRef, { ...pluginModel, model: "gpt-5.4" }, { explicit: true });
  store.setInteractionMode(threadRef, "default");
  store.setPrompt(threadRef, "First");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const controller = await plugin.controller();
  await rs.waitFor(() => expect(controller.getSnapshot().canSubmit).toBe(true));
  expect(controller.actions.requestSubmit()).toBe(true);
  await rs.waitFor(() => expect(dispatches()).toHaveLength(1));
  store.setPrompt(threadRef, "Second");
  await rejectPendingCommand("Not now.");
  const card = page.getByRole("region", { name: "Another version of this draft" });
  await expect.element(card.getByText("First")).toBeVisible({ timeout: 8_000 });
  await rs.waitFor(() => expect(controller.actions.requestInteractionMode("plan")).toBe(true));
  expect(controller.actions.requestModelSelection(pluginModel)).toBe(true);
  await rs.waitFor(() => expect(controller.actions.requestSubmit()).toBe(true));
  await rs.waitFor(() => expect(dispatches()).toHaveLength(2));
  const [first, second] = dispatches();
  expect(second).toMatchObject({ text: "Second", modelSelection: pluginModel });
  expect(second!.messageId).not.toBe(first!.messageId);

  await card.getByRole("button", { name: "Use this version" }).click();
  await rs.waitFor(() =>
    expect(controller.getSnapshot()).toMatchObject({
      text: "First",
      interactionMode: "default",
      modelSelection: { model: "gpt-5.4" },
    }),
  );
  await rs.waitFor(() => expect(controller.actions.requestSubmit()).toBe(true));
  await rs.waitFor(() => expect(dispatches()).toHaveLength(3));
  expect(dispatches()[2]).toMatchObject({
    commandId: first!.commandId,
    messageId: first!.messageId,
    modelSelection: { model: "gpt-5.4" },
  });
});

it.each(["thread", "draft", "multiple models"] as const)(
  "sends with the mode and model a plugin chose (%s)",
  async (destination) => {
    using plugin = installChoicePlugin();
    const thread = threadWithHistory(`plugin-choice-${destination.replaceAll(" ", "-")}`, 1);
    const isDraft = destination !== "thread";
    using _environment = installFakeEnvironment(isDraft ? [] : [thread], {
      acceptCommands: true,
      requiredWorktreeBootstrap: true,
    });
    const launches: OrchestrationV2ThreadLaunchInput[] = [];
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
      launches.push(input);
      return Effect.never;
    });
    // A multi-model send first checks the project's worktree setup commands.
    using _layout = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
      Effect.succeed({ commands: [] }),
    );
    __setClientSettingsForTests(planMode);
    const draftId = DraftId.make(thread.id);
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    const target = isDraft ? draftId : threadRef;
    const store = useComposerDraftStore.getState();
    if (isDraft) {
      store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: thread.id,
        branch: "main",
        envMode: "local",
        environmentSelection: "manual",
        workspaceExplicit: true,
      });
      store.setModelSelection(draftId, { ...pluginModel, model: "gpt-5.4" });
    }
    store.setPrompt(target, "Plan the change");
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [isDraft ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    await using app = await render(<AppRoot router={router} />, { router: false });
    const controller = await plugin.controller();
    await rs.waitFor(() =>
      expect(controller.getSnapshot()).toMatchObject({
        canSubmit: true,
        interactionMode: "default",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        availableModels: [
          { instanceId: "codex", model: "gpt-5.4", label: "GPT-5.4" },
          { instanceId: "codex", model: "gpt-5.5", label: "GPT-5.5" },
        ],
      }),
    );
    await act(() => {
      expect(controller.actions.requestInteractionMode("plan")).toBe(true);
      expect(controller.actions.requestModelSelection(pluginModel)).toBe(true);
      // The composer still holds the old settings, so sending now would run in chat mode.
      expect(controller.actions.requestSubmit()).toBe(false);
    });
    expect(controller.getSnapshot()).toMatchObject({
      interactionMode: "plan",
      modelSelection: pluginModel,
    });
    const fanout = draftFanoutSelectionsAtom(scopedThreadKey(threadRef));
    using _fanout = { [Symbol.dispose]: () => appAtomRegistry.set(fanout, null) };
    if (destination === "multiple models") {
      await act(() =>
        appAtomRegistry.set(fanout, [pluginModel, { ...pluginModel, model: "gpt-5.4" }]),
      );
      expect(controller.getSnapshot()).toMatchObject({ modelSelection: null, availableModels: [] });
      expect(controller.actions.requestModelSelection(pluginModel)).toBe(false);
    }
    await app.getByRole("button", { name: "Submit message", exact: true }).click();

    if (!isDraft) {
      await rs.waitFor(() => expect(dispatches()).toHaveLength(1));
      expect(
        dispatchedCommands().filter(
          ({ type }) => type === "thread.interaction-mode.set" || type === "message.dispatch",
        ),
      ).toEqual([
        expect.objectContaining({ threadId: thread.id, interactionMode: "plan" }),
        expect.objectContaining({ threadId: thread.id, modelSelection: pluginModel }),
      ]);
      return;
    }
    const models = destination === "draft" ? ["gpt-5.5"] : ["gpt-5.4", "gpt-5.5"];
    await rs.waitFor(() => expect(launches).toHaveLength(models.length));
    expect(launches.map((launch) => launch.modelSelection.model).toSorted()).toEqual(models);
    expect(launches.map((launch) => launch.interactionMode)).toEqual(models.map(() => "plan"));
  },
);

/** Opens a composer on gpt-5.4 in chat mode, with a plugin's controller for it. */
async function openChoiceComposer(
  name: string,
  destination: "thread" | "draft",
  providers: ReadonlyArray<unknown> = [CODEX_PROVIDER],
) {
  await using stack = new AsyncDisposableStack();
  const plugin = stack.use(installChoicePlugin());
  const thread = threadWithHistory(name, 1);
  const isDraft = destination === "draft";
  stack.use(
    installFakeEnvironment(isDraft ? [] : [thread], {
      acceptCommands: true,
      providers,
      holdCommand: ({ type }) => type === "message.dispatch",
    }),
  );
  const launches: OrchestrationV2ThreadLaunchInput[] = [];
  const launched = Promise.withResolvers<void>();
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
      launches.push(input);
      return Effect.as(
        Effect.promise(() => launched.promise),
        {
          threadId: thread.id,
          sequence: 1,
          resumed: false,
        },
      );
    }),
  );
  __setClientSettingsForTests(planMode);
  const draftId = DraftId.make(thread.id);
  const target = isDraft ? draftId : scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const store = useComposerDraftStore.getState();
  if (isDraft) {
    store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: thread.id,
      branch: "main",
      envMode: "local",
      environmentSelection: "manual",
      workspaceExplicit: true,
    });
    store.setModelSelection(draftId, { ...pluginModel, model: "gpt-5.4" });
  }
  store.setPrompt(target, "Do the work");
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [isDraft ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`],
    }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  const { actions, getSnapshot, subscribe } = await plugin.controller();
  await rs.waitFor(() =>
    expect(getSnapshot()).toMatchObject({
      canSubmit: true,
      interactionMode: "default",
      modelSelection: { model: "gpt-5.4" },
    }),
  );
  const cleanup = stack.move();
  return {
    actions,
    getSnapshot,
    subscribe,
    launches,
    acceptLaunch: launched.resolve,
    target,
    thread,
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  };
}

it("keeps a message waiting for its image when a plugin then chooses a mode or model", async () => {
  await using composer = await openChoiceComposer("plugin-choice-waiting", "thread");
  const { actions, target } = composer;
  const key = composerTargetKey(target);
  const refusesBoth = () => {
    expect(actions.requestInteractionMode("plan")).toBe(false);
    expect(actions.requestModelSelection(pluginModel)).toBe(false);
  };
  await act(() =>
    addPreparingComposerImages(key, [
      { id: "slow", name: "slow.png", file: new File(["image"], "slow.png"), hidden: false },
    ]),
  );
  await act(() => {
    expect(actions.requestSubmit()).toBe(true);
    // The composer has not rendered the waiting message yet.
    refusesBoth();
  });
  expect(composer.getSnapshot().canSubmit).toBe(false);
  refusesBoth();
  expect(dispatches()).toHaveLength(0);

  await act(() => removePreparingComposerImages(key, new Set(["slow"])));
  await rs.waitFor(() => expect(dispatches()).toHaveLength(1));
  expect(dispatches()[0]).toMatchObject({ modelSelection: { model: "gpt-5.4" } });
  expect(dispatchedCommands().map(({ type }) => type)).not.toContain("thread.interaction-mode.set");
});

it.each(["thread", "draft"] as const)(
  "refuses a plugin's choices while a message is being sent (%s)",
  async (destination) => {
    await using composer = await openChoiceComposer(
      `plugin-choice-busy-${destination}`,
      destination,
    );
    const { actions, launches, target, thread } = composer;
    const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    const refusesBoth = () => {
      expect(actions.requestInteractionMode("plan")).toBe(false);
      expect(actions.requestModelSelection(pluginModel)).toBe(false);
    };
    await act(() => {
      expect(actions.requestSubmit()).toBe(true);
      refusesBoth();
    });
    await rs.waitFor(() =>
      expect(destination === "draft" ? launches : dispatches()).toHaveLength(1),
    );
    refusesBoth();
    if (destination === "draft") {
      // The server has the message, but the picker stays disabled until its thread arrives.
      await act(() => composer.acceptLaunch());
      await rs.waitFor(() =>
        expect(draftSendState(scopedThreadKey(threadRef)).sendInFlight.current).toBe(false),
      );
      expect(document.querySelector("[data-chat-provider-model-picker]")).toHaveProperty(
        "disabled",
        true,
      );
      refusesBoth();
    }
    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(draft?.interactionMode ?? "default").toBe("default");
    expect(draft?.modelSelectionByProvider[pluginModel.instanceId]?.model ?? "gpt-5.4").toBe(
      "gpt-5.4",
    );
  },
);

it("refuses a plugin's actions that expect an older draft", async () => {
  await using composer = await openChoiceComposer("plugin-stale-draft", "thread");
  const { actions, getSnapshot, target } = composer;
  expect(actions.supportsExpectedRevision).toBe(true);
  const read = { expectedRevision: getSnapshot().revision };
  const store = useComposerDraftStore.getState();
  await act(() => store.setPrompt(target, "Typed since then"));
  await rs.waitFor(() => expect(getSnapshot().text).toBe("Typed since then"));
  expect(actions.replaceText("Rewritten", read)).toBe(false);
  expect(actions.requestInteractionMode("plan", read)).toBe(false);
  expect(actions.requestModelSelection(pluginModel, read)).toBe(false);
  expect(actions.requestSubmit(read)).toBe(false);
  expect(getSnapshot()).toMatchObject({
    text: "Typed since then",
    interactionMode: "default",
    modelSelection: { model: "gpt-5.4" },
  });
  expect(dispatches()).toHaveLength(0);

  await act(() =>
    expect(actions.replaceText("Rewritten", { expectedRevision: getSnapshot().revision })).toBe(
      true,
    ),
  );
  await rs.waitFor(() => expect(getSnapshot().text).toBe("Rewritten"));
});

function ReplaceDuringCommit({
  revision,
  record,
}: {
  readonly revision: number;
  readonly record: (result: boolean | void) => void;
}) {
  const { actions } = useComposerController();
  // Runs before the host publishes the snapshot of the same commit.
  useLayoutEffect(() => {
    if (revision > 0) record(actions.replaceText("Late", { expectedRevision: revision - 1 }));
  }, [actions, revision, record]);
  return null;
}

it("refuses the previous revision while the host commits the next one", async () => {
  using _environment = installFakeEnvironment([], { acceptCommands: true });
  using _plugin = installChoicePlugin();
  const edit = rs.fn(() => true);
  const record = rs.fn<(result: boolean | void) => void>();
  const view = (revision: number) => (
    <HostComposerExtensionSurface
      snapshot={{
        environmentId: ENVIRONMENT_ID,
        projectId: null,
        threadId: null,
        draftKey: "commit-order-draft",
        revision,
        text: `Draft ${revision}`,
        attachmentCount: 0,
        canEdit: true,
        canSubmit: true,
        disabledReason: null,
        isRunning: false,
        interactionMode: "default",
        modelSelection: null,
        availableModels: [],
      }}
      onEdit={edit}
      onSubmit={() => true}
      onInteractionMode={() => true}
      onModel={() => true}
      thread={null}
    >
      <ReplaceDuringCommit revision={revision} record={record} />
    </HostComposerExtensionSurface>
  );
  // The host surface needs no router.
  await using screen = await render(view(0), { router: false });
  await screen.rerender(view(1));
  expect(record.mock.calls).toEqual([[false]]);
  expect(edit).not.toHaveBeenCalled();
});

it("checks plan mode against the provider a plugin just chose", async () => {
  const claude = { instanceId: "claudeAgent", model: "claude-opus-4-6" };
  await using composer = await openChoiceComposer("plugin-choice-plan-support", "draft", [
    CODEX_PROVIDER,
    { ...CLAUDE_PROVIDER, showInteractionModeToggle: false },
  ]);
  const { actions, getSnapshot } = composer;
  await act(() => {
    expect(actions.requestModelSelection(claude)).toBe(true);
    expect(actions.requestInteractionMode("plan")).toBe(false);
  });
  expect(getSnapshot()).toMatchObject({ modelSelection: claude, interactionMode: "default" });
  await act(() => expect(actions.requestModelSelection(pluginModel)).toBe(true));
  // The refused choice does not come back with a provider that supports it.
  expect(getSnapshot()).toMatchObject({ modelSelection: pluginModel, interactionMode: "default" });

  await act(() => expect(actions.requestModelSelection(claude)).toBe(true));
  await act(() => {
    expect(actions.requestModelSelection(pluginModel)).toBe(true);
    expect(actions.requestInteractionMode("plan")).toBe(true);
  });
  expect(getSnapshot()).toMatchObject({ modelSelection: pluginModel, interactionMode: "plan" });
});

it("leaves focus alone when a plugin chooses a mode and model", async () => {
  await using composer = await openChoiceComposer("plugin-choice-focus", "thread");
  const { actions, getSnapshot } = composer;
  const outside = document.body.appendChild(document.createElement("input"));
  using _outside = { [Symbol.dispose]: () => outside.remove() };
  outside.focus();
  await act(() => {
    expect(actions.requestInteractionMode("plan")).toBe(true);
    expect(actions.requestModelSelection(pluginModel)).toBe(true);
  });
  expect(getSnapshot()).toMatchObject({ modelSelection: pluginModel, interactionMode: "plan" });
  // The composer moves focus in a later frame.
  await act(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));
  expect(document.activeElement).toBe(outside);
});

it("tells a plugin about changed choices, not about an equal model list", async () => {
  await using composer = await openChoiceComposer("plugin-choice-quiet", "thread");
  const { actions, getSnapshot, subscribe, thread } = composer;
  const before = getSnapshot();
  const changed = rs.fn();
  using _subscription = { [Symbol.dispose]: subscribe(changed) };
  // The update that renames the thread also rebuilds the model list, with the same models.
  await act(() => publishFakeThreads([{ ...thread, title: "Renamed" }]));
  await expect
    .element(page.getByRole("textbox", { name: "Message Renamed", exact: true }))
    .toBeVisible();
  expect(changed).not.toHaveBeenCalled();
  expect(getSnapshot()).toBe(before);
  await act(() => expect(actions.requestInteractionMode("plan")).toBe(true));
  expect(changed).toHaveBeenCalledOnce();
});

it("refuses a plugin's mode and model choices the user could not make here", async () => {
  using plugin = installChoicePlugin();
  const thread = threadWithHistory("plugin-choice-refused", 1);
  const other = threadWithHistory("plugin-choice-other", 1);
  // Read again on every session refresh.
  const permissions: AuthEnvironmentScope[] = [...AuthStandardClientScopes];
  using _environment = installFakeEnvironment([thread, other], {
    acceptCommands: true,
    // Main keeps a started thread on its provider, so Claude's model must not be offered.
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    permissions,
  });
  __setClientSettingsForTests({ ...planMode, planModeEnabled: false });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${other.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const withoutPlanMode = await plugin.controller(other.id);
  await rs.waitFor(() => expect(withoutPlanMode.getSnapshot().availableModels).toHaveLength(2));
  expect(withoutPlanMode.actions.requestInteractionMode("plan")).toBe(false);

  __setClientSettingsForTests(planMode);
  await router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  const { actions, getSnapshot } = await plugin.controller(thread.id);
  await rs.waitFor(() =>
    expect(getSnapshot().availableModels.map(({ model }) => model)).toEqual(["gpt-5.4", "gpt-5.5"]),
  );
  const draftOf = ({ id }: { readonly id: ThreadId }) =>
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, id));
  const refusesBoth = () => {
    expect(actions.requestInteractionMode("plan")).toBe(false);
    expect(actions.requestModelSelection(pluginModel)).toBe(false);
    expect(draftOf(thread)?.interactionMode ?? null).toBeNull();
    expect(draftOf(thread)?.activeProvider ?? null).toBeNull();
  };
  expect(actions.requestModelSelection({ ...pluginModel, model: "gpt-unknown" })).toBe(false);
  expect(
    actions.requestModelSelection({ instanceId: "claudeAgent", model: "claude-opus-4-6" }),
  ).toBe(false);
  expect(actions.requestInteractionMode("other" as never)).toBe(false);

  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const refreshScopes = async (next: ReadonlyArray<AuthEnvironmentScope>) => {
    permissions.splice(0, permissions.length, ...next);
    await act(() => appAtomRegistry.refresh(session));
    await rs.waitFor(() =>
      expect(readEnvironmentScope(ENVIRONMENT_ID, AuthOrchestrationOperateScope)).toBe(
        next.includes(AuthOrchestrationOperateScope),
      ),
    );
  };
  await refreshScopes(
    AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationOperateScope),
  );
  refusesBoth();
  await refreshScopes(AuthStandardClientScopes);

  await act(() => publishFakeThreads([withRequest(thread, "user_input", "Which path?"), other]));
  await expect.element(page.getByText("Which path?")).toBeVisible();
  refusesBoth();
  // The question has its own controller, which has to refuse too.
  const answering = await plugin.controller(thread.id);
  expect(answering.actions).not.toBe(actions);
  expect(answering.actions.requestInteractionMode("plan")).toBe(false);
  expect(answering.actions.requestModelSelection(pluginModel)).toBe(false);
  await act(() => publishFakeThreads([thread, other]));
  await expect.element(page.getByText("Which path?")).not.toBeAttached();

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
  refusesBoth();
  expect(draftOf(other)?.interactionMode ?? null).toBeNull();

  const next = await plugin.controller(other.id);
  await act(() => expect(next.actions.requestInteractionMode("plan")).toBe(true));
  expect(draftOf(other)?.interactionMode).toBe("plan");
  // Both requests still see plan mode on screen, so the last one has to win.
  await act(() => {
    expect(next.actions.requestInteractionMode("default")).toBe(true);
    expect(next.actions.requestInteractionMode("plan")).toBe(true);
  });
  expect(draftOf(other)?.interactionMode).toBe("plan");
  await act(() => plugin.unregister());
  expect(next.actions.requestInteractionMode("default")).toBe(false);
  expect(next.actions.requestModelSelection(pluginModel)).toBe(false);
  expect(draftOf(other)?.interactionMode).toBe("plan");
});

/** A thread in plan mode whose last run proposed a plan. */
async function openProposedPlan(name: string, holdCommand?: (type: string) => boolean) {
  await using stack = new AsyncDisposableStack();
  const plugin = stack.use(installChoicePlugin());
  const base = threadWithHistory(name, 1);
  const planId = PlanId.make(`${name}-plan`);
  const thread = {
    ...base,
    plans: [
      {
        id: planId,
        threadId: base.id,
        runId: base.runs[0]!.id,
        nodeId: NodeId.make(`${name}-node`),
        kind: "proposed_plan" as const,
        status: "active" as const,
        markdown: "# Ship it\n\n- step 1",
      },
    ],
  };
  stack.use(
    installFakeEnvironment([thread], {
      acceptCommands: true,
      holdCommand: ({ type }) => holdCommand?.(type) === true,
    }),
  );
  __setClientSettingsForTests(planMode);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const store = useComposerDraftStore.getState();
  store.setInteractionMode(threadRef, "plan");
  store.setPrompt(threadRef, "Unsent note");
  stack.defer(() => store.clearComposerContent(threadRef));
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  const controller = await plugin.controller(thread.id);
  await rs.waitFor(() =>
    expect(controller.thread.getSnapshot()).toMatchObject({
      proposedPlan: { id: planId, title: "Ship it", markdown: "# Ship it\n\n- step 1" },
      canStartTurn: true,
    }),
  );
  const sourcePlanRef = { threadId: thread.id, planId };
  return Object.assign(stack.move(), {
    controller,
    planId,
    router,
    sourcePlanRef,
    store,
    threadRef,
  });
}

it("a plugin implements the proposed plan on its thread and leaves the draft alone", async () => {
  await using open = await openProposedPlan("plugin-implements-plan");
  const { controller, planId, sourcePlanRef, store, threadRef } = open;
  const text = "Implement it";
  await act(async () => {
    expect(await controller.actions.startTurn({ text, implementsPlanId: "another-plan" })).toBe(
      false,
    );
  });
  expect(dispatches()).toEqual([]);
  await act(async () => {
    expect(
      await controller.actions.startTurn({
        text,
        implementsPlanId: planId,
        interactionMode: "default",
      }),
    ).toBe(true);
  });
  expect(dispatches()).toMatchObject([{ threadId: threadRef.threadId, text, sourcePlanRef }]);
  expect(store.getComposerDraft(threadRef)).toMatchObject({
    prompt: "Unsent note",
    interactionMode: "default",
  });
});

it.each([true, false])(
  "a plugin implements the plan in a new thread, which only stays if its turn started (%s)",
  async (accepted) => {
    await using open = await openProposedPlan(
      `plugin-implements-elsewhere-${accepted}`,
      (type) => !accepted && type === "message.dispatch",
    );
    const { controller, planId, router, sourcePlanRef, threadRef } = open;
    const started = controller.actions.startTurn({
      text: "Implement it",
      implementsPlanId: planId,
      interactionMode: "default",
      newThread: { title: "Implement Ship it" },
    });
    if (!accepted) {
      await rs.waitFor(() => expect(dispatches()).toHaveLength(1));
      await rejectPendingCommand("Not now.");
    }
    await act(async () => {
      expect(await started).toBe(accepted);
    });
    const created = dispatchedCommands().find(({ type }) => type === "thread.create")!;
    expect(created).toMatchObject({ title: "Implement Ship it", interactionMode: "default" });
    const threadId = "threadId" in created ? created.threadId : undefined;
    expect(threadId).not.toBe(threadRef.threadId);
    expect(dispatches()).toMatchObject([{ threadId, text: "Implement it", sourcePlanRef }]);
    expect(dispatchedCommands().filter(({ type }) => type === "thread.delete")).toMatchObject(
      accepted ? [] : [{ threadId }],
    );
    if (!accepted) {
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${threadRef.threadId}`);
      await expect.element(page.getByText("Could not start the new thread")).toBeVisible();
    }
  },
);

const meterRelease = {
  installed: { releaseId: "context-meter-v1", enabled: true },
  available: { releaseId: "context-meter-v1", digest: "a".repeat(64) },
};
const meterCatalog = (entry: Partial<PluginCatalogEntry>): PluginCatalog => ({
  registries: [],
  plugins: [
    {
      pluginId: "t3/context-meter",
      kind: "feature",
      title: "Context meter",
      description: "Shows how full the context is.",
      update: "none",
      usedBy: [],
      hasSettings: false,
      ...entry,
    },
  ],
  restartRequired: false,
  canRollback: { provider: false, feature: false },
  overridden: { provider: false, feature: false },
});

async function openWithMeterSetting(hadMeter: boolean, entry: Partial<PluginCatalogEntry>) {
  await using stack = new AsyncDisposableStack();
  const thread = threadWithHistory("plugin-offer", 1);
  stack.use(installFakeEnvironment([thread]));
  const read = rs.fn(() => Effect.succeed(meterCatalog(entry)));
  stack.use(answerRpc(WS_METHODS.serverListPlugins, read));
  const { environment } = makeServerConfig([]);
  publishServerConfig({
    environment: {
      ...environment,
      capabilities: { ...environment.capabilities, pluginCatalog: true },
    },
  });
  const app = stack.use(
    await openApp(`/${ENVIRONMENT_ID}/${thread.id}`, () =>
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
        contextWindowMeterEnabled: hadMeter,
      }),
    ),
  );
  return Object.assign(stack.move(), { read, router: app.router });
}

function freshStorage(): Disposable {
  localStorage.clear();
  return { [Symbol.dispose]: () => localStorage.clear() };
}

const meterOffer = page.getByText("The context window indicator is now a plugin");

it("offers the context meter once to someone who had it on", async () => {
  using _storage = freshStorage();
  {
    await using app = await openWithMeterSetting(true, { available: meterRelease.available });
    await expect.element(meterOffer).toBeVisible();
    await page.getByRole("button", { name: "View plugin" }).click();
    await rs.waitFor(() =>
      expect(app.router.state.location.pathname).toBe("/settings/plugins/t3/context-meter"),
    );
    await expect.element(meterOffer).not.toBeAttached();
  }
  await using again = await openWithMeterSetting(true, { available: meterRelease.available });
  await expect.element(page.getByText("Answer 0 for plugin-offer.")).toBeVisible();
  expect(again.read).not.toHaveBeenCalled();
});

it("does not read the plugin list for someone who never had it on", async () => {
  using _storage = freshStorage();
  await using app = await openWithMeterSetting(false, { available: meterRelease.available });
  await expect.element(page.getByText("Answer 0 for plugin-offer.")).toBeVisible();
  expect(app.read).not.toHaveBeenCalled();
});

it("does not offer an installed plugin, also after it is uninstalled", async () => {
  using _storage = freshStorage();
  {
    await using app = await openWithMeterSetting(true, { installed: meterRelease.installed });
    await rs.waitFor(() => expect(app.read).toHaveBeenCalled());
    await rs.waitFor(() =>
      expect(localStorage.getItem("t3code:plugin-offer-answered:v1:t3/context-meter")).toBe("true"),
    );
  }
  await using again = await openWithMeterSetting(true, { available: meterRelease.available });
  await expect.element(page.getByText("Answer 0 for plugin-offer.")).toBeVisible();
  expect(again.read).not.toHaveBeenCalled();
});

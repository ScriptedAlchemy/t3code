import { toFeatureUiRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { COMPOSER_LAYOUT_SLOTS } from "@t3tools/plugin-api/ui-release";
import type { ComposerIntent, UiPlugin } from "@t3tools/plugin-api/ui";
import { initializeInstalledFeatures } from "~/federation/featurePlugins";
import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  ComposerExtensionSurface,
  createComposerController,
  useComposerController,
  type ComposerActionButtonProps,
  type ComposerSurfaceProps,
} from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import * as Effect from "effect/Effect";
import { Suspense, lazy, useState, type ComponentType } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import { draftActionRelease } from "@t3tools/plugin-draft-action/release";
import { AppRoot } from "~/AppRoot";
// Transform the real composer before the test's timeout starts.
import "~/components/ChatView";
import { ComposerControl } from "~/components/chat/ComposerControl";
import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  publishFeaturePlugins,
  rejectPendingCommand,
  threadWithHistory,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "composer-ui-image", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/composer-ui-image", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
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
    ...composerLayoutRelease(),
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
    },
    { appendText: () => false, replaceText: () => false, requestSubmit: () => false },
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
  await expect.element(screen.getByTestId("outer-loading")).not.toBeInTheDocument();
  await act(() =>
    owner.publish({ ...owner.controller.getSnapshot(), text: "Edited while waiting", revision: 1 }),
  );
  await act(() => pending.resolve({ default: ResolvedComposerFooter }));
  await expect
    .element(screen.getByTestId("resolved-composer-footer"))
    .toMatchTextContent(/^Edited while waiting/);
  await expect.element(screen.getByTestId("retained-host-controls")).toBeVisible();
});

it("uses the built-in editor for structured drafts and when the selected editor unloads", async () => {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins({
    format: 1,
    selectedEditor: "t3/composer-layout/plain-editor",
    plugins: [{ enabled: true, release: composerLayoutRelease() }],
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
  await expect.element(builtIn).not.toBeInTheDocument();
  await editor.fill("Review [README.md](./README.md) ");
  await expect.element(builtIn).toHaveTextContent("Review README.md");
  await expect.element(editor).not.toBeInTheDocument();

  await act(() => builtIn.element().focus());
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await cdp().send("Input.insertText", { text: "Keep this" });
  await expect.element(editor).toHaveValue("Keep this");
  await editor.fill("Keep this draft");
  await expect.element(editor).toHaveValue("Keep this draft");
  await expect.element(submit).toBeEnabled();
  await act(() => installed.dispose());
  await expect.element(builtIn).toHaveTextContent("Keep this draft");
  await expect.element(editor).not.toBeInTheDocument();

  await submit.click();
  await vi.waitFor(() =>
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
      { enabled: true, release: composerLayoutRelease() },
      { enabled: true, release: draftActionRelease() },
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
  expect(getComputedStyle(layout.element()).display).toBe("inline-flex");
  await page.getByRole("button", { name: "Insert fixture draft", exact: true }).click();
  await expect.element(editor).toHaveTextContent("Federated draft action");
  await expect
    .element(page.getByTestId("federated-composer-summary"))
    .toHaveTextContent("22 characters · 0 attachments");

  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " [fixture-block]" });
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  const validation = page.getByText("Remove [fixture-block] before sending this fixture draft.", {
    exact: true,
  });
  await expect.element(validation).toBeVisible();
  const messages = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");
  expect(messages()).toHaveLength(0);
  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " keyboard" });
  await expect.element(editor).toHaveTextContent("Federated draft action [fixture-block] keyboard");
  await expect.element(validation).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);
  await expect.element(editor).toMatchTextContent(/\[fixture-block\]/);

  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await cdp().send("Input.insertText", { text: "Retained draft" });
  await expect.element(editor).toHaveTextContent("Retained draft");
  using _uploads = acceptAttachmentUploads();
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    ),
    (char) => char.charCodeAt(0),
  );
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([bytes], "retained.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "retained.png" })).toBeVisible();
  await expect
    .element(page.getByTestId("federated-composer-summary"))
    .toMatchTextContent(/^\d+ characters · 1 attachments$/);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " [fixture-crash] [fixture-block]" });
  await expect.element(layout).not.toBeInTheDocument();
  await expect
    .element(editor)
    .toMatchTextContent(/Retained draft[\s\S]*\[fixture-crash\] \[fixture-block\]/);
  await expect.element(page.getByRole("img", { name: "retained.png" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Insert fixture draft", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect.element(validation).toBeVisible();
  expect(messages()).toHaveLength(0);

  // Focus the editor itself; clicking its center can open the inline image preview.
  await act(() => editor.element().focus());
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await cdp().send("Input.insertText", { text: "Approved federated draft" });
  await page.getByRole("button", { name: "Remove retained.png", exact: true }).click();
  await expect.element(page.getByRole("img", { name: "retained.png" })).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Approved federated draft");
  await expect.element(validation).not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(messages()).toHaveLength(1));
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

it("uses admitted layout parts and prepares the actual send without replacing the retained draft", async () => {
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
  const prepare = vi.fn(({ snapshot }: ComposerIntent) => ({
    text: `Prepared: ${snapshot.text}`,
    dispatchMode: "queue" as const,
  }));
  const validate = vi.fn(({ snapshot }: ComposerIntent) =>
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
        ...release,
        target: "web",
        contributions: [
          { kind: "composer.layout", localId: "layout", Component: RetainedLayout },
          { kind: "composer.intent.prepare", localId: "prepare", prepare },
          { kind: "composer.intent.validate", localId: "policy", validate },
        ],
      } satisfies UiPlugin,
    }),
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const thread = threadWithHistory("retained-composer", 1);
  const admitted = {
    pluginId,
    releaseId,
    hostApiVersion: featureHostCompatibility.hostApiVersion,
    generation: "one",
    available: true,
    operations: [],
  };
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
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    await cdp().send("Input.insertText", { text });
    await expect.element(editor).toHaveTextContent(text);
  };

  await expect.element(editor).toBeVisible();
  await expect.element(layout).not.toBeInTheDocument();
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
  await expect.element(editor).toHaveTextContent("Keep [reject]");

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
  editor.element().dispatchEvent(
    new ClipboardEvent("paste", {
      clipboardData: clipboard,
      bubbles: true,
      cancelable: true,
    }),
  );
  const image = app.getByRole("img", { name: "layout.png" });
  await expect.element(image).toBeVisible();
  await act(() => publishFeaturePlugins([{ ...admitted, releaseId: "wrong-release" }]));
  await expect.element(layout).not.toBeInTheDocument();
  await expect.element(editor).toMatchTextContent(/^Keep the original/);
  await expect.element(image).toBeVisible();
  await act(() => publishFeaturePlugins([admitted]));
  await expect.element(layout).toBeVisible();
  await app.getByRole("button", { name: "Omit submit controls", exact: true }).click();
  await expect.element(layout).not.toBeInTheDocument();
  await expect.element(editor).toMatchTextContent(/^Keep the original/);
  await expect.element(image).toBeVisible();
  await submit.click();
  await vi.waitFor(() =>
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
  await expect.element(editor).toMatchTextContent(/^Keep the original/);
  await expect.element(image).toBeVisible();

  await act(() => installed.dispose());
  rejectDispatch = false;
  await submit.click();
  await vi.waitFor(() => {
    const [prepared, fallback] = sent();
    expect(fallback).toMatchObject({
      text: prepared?.text.replace(/^Prepared: /, ""),
      attachments: [expect.objectContaining({ name: "layout.png" })],
    });
  });
  expect(prepare).toHaveBeenCalledTimes(2);
});

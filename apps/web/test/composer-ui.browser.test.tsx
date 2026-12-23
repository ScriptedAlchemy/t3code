import { toFeatureUiRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { COMPOSER_LAYOUT_SLOTS } from "@t3tools/plugin-api/ui-release";
import type { ComposerIntent, UiPlugin } from "@t3tools/plugin-api/ui";
import { initializeInstalledFeatures } from "~/federation/featurePlugins";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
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
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { readThreadShell } from "~/state/entities";
import { chooseAudioDestination } from "~/speech/voiceConsent";
import {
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
      await expect.element(stop).not.toBeInTheDocument();
      return;
    }
    await expect.element(card.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
    await expect.element(card.getByRole("button", { name: "Decline", exact: true })).toBeEnabled();
    await stop.click();
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((command) => command.type === "thread.stop")).toEqual([
        expect.objectContaining({ threadId: thread.id }),
      ]),
    );
  },
);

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
    using _worker = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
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
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await compressionStarted.promise;
    await userEvent.keyboard("Original image prompt{Enter}");
    await expect.element(app.getByText("Sending once image is ready")).toBeVisible();
    expect(prepare).not.toHaveBeenCalled();

    await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(app.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
    await editor.click();
    await userEvent.keyboard("Keep the destination draft");
    if (outcome === "generation changed") {
      await act(() => publishFeaturePlugins([{ ...admitted, generation: "two" }]));
    }
    if (outcome === "project changed") {
      await act(() => publishFakeThreads([{ ...original, projectId: newProject }, other]));
      await vi.waitFor(() => expect(readThreadShell(originalRef)?.projectId).toBe(newProject));
    }
    compression.resolve();

    const expectedMessage = {
      text: "Prepared: Original image prompt",
      attachments: [expect.objectContaining({ name: "held.png", id: "composer-ui-image" })],
    };
    if (outcome === "send" || outcome === "dispatch refused" || isDraft) {
      await vi.waitFor(() => {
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
    using _speech = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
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
    using _microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(() => {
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
    await userEvent.keyboard("Keep the other voice draft");
    if (outcome === "unload") await act(() => installed.dispose());
    const transcript = outcome === "validation refusal" ? "Dictated [reject]" : "Dictated request";
    await act(() => transcription.resolve(transcript));
    const originalRef = scopeThreadRef(ENVIRONMENT_ID, original.id);

    if (outcome === "send") {
      await vi.waitFor(() =>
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

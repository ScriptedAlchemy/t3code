import { createInstance } from "@module-federation/runtime";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  FeatureClientProvider,
  useFeatureClient,
  type FeatureClient,
} from "@t3tools/plugin-api/feature-client";
import {
  ComposerExtensionSurface,
  ComposerParts,
  createComposerController,
  useComposerController,
  type ComposerActionButtonProps,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { ComposerControl } from "~/components/chat/ComposerControl";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { uiClientShares } from "~/federation/uiShares";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "./fakeEnvironment";
import { act, render } from "./render";

vi.mock("../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

interface FixtureModule {
  readonly uiPlugin: UiPlugin;
  readonly runtimeIdentity: {
    readonly useState: typeof useState;
    readonly useComposerController: typeof useComposerController;
    readonly ComposerParts: typeof ComposerParts;
    readonly useFeatureClient: typeof useFeatureClient;
  };
}

async function loadFixture(release: UiPluginRelease) {
  const runtime = createInstance({
    name: "thread_context_browser_test_host",
    remotes: [
      {
        name: "thread_context_browser_test",
        entry: new URL(release.artifacts.web.entry, window.location.href).href,
      },
    ],
    shared: uiClientShares,
    shareStrategy: "loaded-first",
  });
  const remote = await runtime.loadRemote<FixtureModule>("thread_context_browser_test/ui");
  expect(remote?.runtimeIdentity.useState).toBe(useState);
  expect(remote?.runtimeIdentity.useComposerController).toBe(useComposerController);
  expect(remote?.runtimeIdentity.ComposerParts).toBe(ComposerParts);
  expect(remote?.runtimeIdentity.useFeatureClient).toBe(useFeatureClient);
  return remote;
}

function FixtureActionButton(props: ComposerActionButtonProps) {
  return <ComposerControl {...props} />;
}

it("keeps a pending context read when only composer submission status changes", async () => {
  const release = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(
    undefined,
    { format: 1, plugins: [{ enabled: true, release }] },
    loadFixture,
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const response = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const client: FeatureClient = {
    threadPolicy: {
      availability: () => ({ available: false, code: "unavailable" }),
      read: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
      rebind: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
      recover: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
    },
    subscriptionAvailability: () => ({ available: false, code: "unavailable" }),
    watch: async () => ({ ok: false, code: "unavailable", retryable: false }),
    commandAvailability: () => ({ available: false, code: "unavailable" }),
    command: async (_identity, _domain, _command, _input, options) => ({
      ok: false,
      commandId: options.commandId,
      code: "unavailable",
      retryable: false,
      uncertain: false,
    }),
    availability: () => ({ available: true }),
    invoke: async (_identity, operation, _input, options) => {
      started.resolve(options.signal);
      const decodeOutput = Schema.decodeUnknownSync(operation.output);
      return { ok: true, value: decodeOutput(await response.promise) };
    },
  };
  const appended: string[] = [];
  const owner = createComposerController(
    {
      environmentId: "status-environment",
      projectId: "status-project",
      threadId: "status-thread",
      draftKey: "status-draft",
      revision: 0,
      text: "Retained draft",
      attachmentCount: 1,
      canEdit: true,
      canSubmit: false,
      disabledReason: "Provider is loading",
      isRunning: false,
    },
    {
      appendText: (text) => {
        appended.push(text);
        return true;
      },
      replaceText: () => false,
      requestSubmit: () => false,
    },
  );
  using _owner = { [Symbol.dispose]: () => owner.dispose() };
  await using screen = await render(
    <FeatureClientProvider client={client}>
      <ComposerExtensionSurface
        registry={installed.registry}
        controller={owner.controller}
        ActionButton={FixtureActionButton}
      />
    </FeatureClientProvider>,
    // This exercises the emitted contribution against public controller and client boundaries.
    { router: false },
  );
  await screen.getByTestId("federated-thread-context").click();
  const signal = await started.promise;
  expect(signal).toBeDefined();
  await act(() =>
    owner.publish({
      ...owner.controller.getSnapshot(),
      revision: 1,
      canSubmit: true,
      disabledReason: null,
      isRunning: true,
    }),
  );
  expect(signal?.aborted).toBe(false);
  await act(() =>
    response.resolve({
      environmentId: "status-environment",
      projectId: "status-project",
      threadId: "status-thread",
      projectTitle: "Status project",
      threadTitle: "Status thread",
    }),
  );
  await expect
    .element(screen.getByTestId("federated-thread-context-status"))
    .toHaveTextContent("Thread context inserted.");
  expect(appended).toEqual(["Project: Status project\nThread: Status thread"]);
});

it("keeps a focused mobile composer's pending emitted context read alive and prevents stale edits after editing, navigation and unmount", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(414, 896);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const release = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(
    undefined,
    { format: 1, plugins: [{ enabled: true, release }] },
    loadFixture,
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory("feature-context-first", 1);
  const second = threadWithHistory("feature-context-second", 1);
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        available: true,
        generation: "browser-generation",
        operations: release.operations,
      },
    ],
  });
  const pending: Array<{
    readonly input: PluginOperationInput;
    readonly reply: (title: string) => void;
    finished: boolean;
  }> = [];
  using _queries = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) =>
    Effect.callback<PluginOperationResult>((resume) => {
      const request = {
        input,
        reply: (title: string) =>
          resume(
            Effect.succeed({
              requestId: input.requestId,
              value: {
                ...input.scope,
                projectTitle: "Shared project",
                threadTitle: title,
                projectLabel: "Workspace",
                threadLabel: "Conversation",
              },
            }),
          ),
        finished: false,
      };
      pending.push(request);
      return Effect.sync(() => {
        request.finished = true;
      });
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot owns the router and the shared connection runtime.
    router: false,
  });
  const action = page.getByTestId("federated-thread-context");
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Retained context draft" });
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toMatchTextContent(/Retained context draft/);
  await expect.element(action).toBeEnabled();
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  // Becoming disabled used to blur the editor, unmount the mobile footer and abort this RPC.
  await expect.element(action).toBeDisabled();
  await expect.element(editor).toHaveFocus();
  await expect
    .element(screen.container.querySelector<HTMLDivElement>('[data-chat-composer-footer="true"]'))
    .toBeVisible();
  expect(pending[0]!.input).toMatchObject({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation: "browser-generation",
    operationId: "thread-context",
    operationVersion: "1",
    scope: { environmentId: ENVIRONMENT_ID, threadId: first.id },
  });
  expect(pending[0]!.finished).toBe(false);
  await act(() => pending[0]!.reply("First thread"));
  await expect.element(editor).toMatchTextContent(/Retained context draft/);
  await expect
    .element(editor)
    .toMatchTextContent(/Workspace: Shared project\s*Conversation: First thread/);
  await expect
    .element(page.getByTestId("federated-thread-context-status"))
    .toHaveTextContent("Thread context inserted.");

  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " preserved edit" });
  await vi.waitFor(() => expect(pending[1]!.finished).toBe(true));
  await act(() => pending[1]!.reply("Must not overwrite an edit"));
  await expect.element(editor).toMatchTextContent(/preserved edit/);
  await expect.element(editor).not.toMatchTextContent(/Must not overwrite/);

  await expect.element(action).toBeEnabled();
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await vi.waitFor(() => expect(pending[2]!.finished).toBe(true));
  await act(() => pending[2]!.reply("Must not enter another thread"));
  await expect.element(editor).not.toMatchTextContent(/Must not enter/);
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(4));
  expect(pending[3]!.input.scope.threadId).toBe(second.id);
  await screen.unmount();
  await vi.waitFor(() => expect(pending[3]!.finished).toBe(true));
});

import { createInstance } from "@module-federation/runtime";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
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

it("runs the emitted feature UI through the host client and prevents stale edits after editing, navigation and unmount", async () => {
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
              value: { ...input.scope, projectTitle: "Shared project", threadTitle: title },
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
  await expect.element(action).toBeEnabled();
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  expect(pending[0]!.input).toMatchObject({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation: "browser-generation",
    operationId: "thread-context",
    operationVersion: "1",
    scope: { environmentId: ENVIRONMENT_ID, threadId: first.id },
  });
  await act(() => pending[0]!.reply("First thread"));
  await expect.element(editor).toMatchTextContent(/Project: Shared project\s*Thread: First thread/);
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

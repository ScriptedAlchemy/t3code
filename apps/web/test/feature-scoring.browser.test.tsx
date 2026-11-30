import { createInstance } from "@module-federation/runtime";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  CheckpointId,
  RunId,
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import {
  scoringDomain,
  scoringRelease,
  type ScoringResult,
} from "@t3tools/plugin-thread-context/scoring-metadata";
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
    name: "scoring_browser_test_host",
    remotes: [
      {
        name: "scoring_browser_test",
        entry: new URL(release.artifacts.web.entry, window.location.href).href,
      },
    ],
    shared: uiClientShares,
    shareStrategy: "loaded-first",
  });
  const remote = await runtime.loadRemote<FixtureModule>("scoring_browser_test/scoring");
  expect(remote?.runtimeIdentity.useState).toBe(useState);
  expect(remote?.runtimeIdentity.useComposerController).toBe(useComposerController);
  expect(remote?.runtimeIdentity.ComposerParts).toBe(ComposerParts);
  expect(remote?.runtimeIdentity.useFeatureClient).toBe(useFeatureClient);
  return remote;
}

it("reads the emitted scoring result through the authenticated client on mobile and discards responses after navigation or unmount", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(414, 896);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const release = scoringRelease("file:///unused-node-fixture/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(
    undefined,
    { format: 1, plugins: [{ enabled: true, release }] },
    loadFixture,
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory("scoring-first", 1);
  const second = threadWithHistory("scoring-second", 1);
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        available: true,
        generation: "scoring-browser-generation",
        operations: release.operations,
        domains: [
          {
            localId: scoringDomain.localId,
            stateVersion: scoringDomain.stateVersion,
            commands: scoringDomain.commands,
          },
        ],
      },
    ],
  });
  const pending: Array<{
    readonly input: PluginOperationInput;
    readonly reply: (result: typeof ScoringResult.Type | null) => void;
    finished: boolean;
  }> = [];
  using _queries = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) =>
    Effect.callback<PluginOperationResult>((resume) => {
      const request = {
        input,
        reply: (result: typeof ScoringResult.Type | null) =>
          resume(Effect.succeed({ requestId: input.requestId, value: { result } })),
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
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const action = page.getByTestId("federated-scoring");
  const status = page.getByTestId("federated-scoring-status");
  const editor = page.getByTestId("composer-editor");
  await expect.element(action).toBeEnabled();
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Keep the result review draft" });
  await expect.element(editor).toMatchTextContent(/Keep the result review draft/);
  await page.screenshot({ path: "__screenshots__/scoring-mobile-before.png" });
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  await expect.element(action).toBeDisabled();
  await expect.element(editor).toHaveFocus();
  await expect
    .element(screen.container.querySelector<HTMLDivElement>('[data-chat-composer-footer="true"]'))
    .toBeVisible();
  await page.screenshot({ path: "__screenshots__/scoring-mobile-pending.png" });
  expect(pending[0]!.input).toMatchObject({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation: "scoring-browser-generation",
    operationId: "result",
    operationVersion: "1",
    scope: { environmentId: ENVIRONMENT_ID, threadId: first.id },
    input: {},
  });
  await act(() => pending[0]!.reply(null));
  await expect.element(status).toHaveTextContent("No completed result score yet.");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toMatchTextContent(/Keep the result review draft/);

  const result = {
    runId: RunId.make("scoring-browser-run"),
    checkpointId: CheckpointId.make("scoring-browser-checkpoint"),
    evidenceTruncated: false,
    score: 87,
    summary: "The result is clear and complete.",
  } satisfies typeof ScoringResult.Type;
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  // Reading a score has no draft mutation, so an edit does not invalidate the read.
  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " with a later edit" });
  expect(pending[1]!.finished).toBe(false);
  await act(() => pending[1]!.reply(result));
  await expect.element(status).toHaveTextContent("Score 87/100: The result is clear and complete.");
  await expect.element(editor).toMatchTextContent(/Keep the result review draft with a later edit/);
  await page.screenshot({ path: "__screenshots__/scoring-mobile-after.png" });

  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await vi.waitFor(() => expect(pending[2]!.finished).toBe(true));
  await act(() => pending[2]!.reply({ ...result, summary: "A stale score from another thread" }));
  await expect.element(status).not.toBeInTheDocument();
  await expect.element(editor).not.toMatchTextContent(/Keep the result review draft/);
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(4));
  expect(pending[3]!.input.scope.threadId).toBe(second.id);
  await act(() => pending[3]!.reply({ ...result, evidenceTruncated: true }));
  await expect
    .element(status)
    .toHaveTextContent("Score 87/100 (partial result): The result is clear and complete.");

  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(5));
  await screen.unmount();
  await vi.waitFor(() => expect(pending[4]!.finished).toBe(true));
});

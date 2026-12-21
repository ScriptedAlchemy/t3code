import { createMemoryHistory } from "@tanstack/react-router";
import {
  CheckpointId,
  RunId,
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import {
  scoringDomain,
  scoringRelease,
  type ScoringResult,
} from "@t3tools/plugin-thread-context/scoring-metadata";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

it("reads the emitted score in a narrow composer and drops reads after navigation or unmount", async () => {
  createTestFederationHost();
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(414, 896);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const context = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const release = scoringRelease("file:///unused-node-fixture/scoring/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [
      { enabled: true, release: context },
      { enabled: true, release },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory("scoring-first", 1);
  const second = threadWithHistory("scoring-second", 1);
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [
      {
        pluginId: context.pluginId,
        releaseId: context.releaseId,
        hostApiVersion: context.hostApiVersion,
        available: true,
        generation: "context-browser-generation",
        operations: context.operations,
      },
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
  await using screen = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    // AppRoot owns the router and the shared connection runtime.
    router: false,
  });
  const action = page.getByTestId("federated-scoring");
  const status = page.getByTestId("federated-scoring-status");
  const editor = page.getByTestId("composer-editor");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await expect.element(editor).toHaveFocus();
  await cdp().send("Input.insertText", { text: "Keep the result review draft" });
  await expect.element(page.getByTestId("federated-thread-context")).toBeEnabled();
  await expect.element(action).toBeEnabled();
  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  await expect.element(action).toBeDisabled();
  await expect.element(editor).toHaveFocus();
  await expect
    .element(screen.container.querySelector<HTMLDivElement>('[data-chat-composer-footer="true"]'))
    .toBeVisible();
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
  // A read-only score never writes the draft, so an edit while it is pending survives.
  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: " with a later edit" });
  await act(() => pending[1]!.reply(result));
  await expect.element(status).toHaveTextContent("Score 87/100: The result is clear and complete.");
  await expect.element(editor).toMatchTextContent(/Keep the result review draft with a later edit/);

  await action.click();
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await vi.waitFor(() => expect(pending[2]!.finished).toBe(true));
  await act(() => pending[2]!.reply({ ...result, summary: "A stale score from another thread" }));
  await expect.element(status).not.toBeInTheDocument();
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

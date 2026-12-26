import { createMemoryHistory } from "@tanstack/react-router";
import { CheckpointId, RunId } from "@t3tools/contracts/baseSchemas";
import type { PluginOperationInput, PluginOperationResult } from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import {
  scoringDomain,
  scoringRelease,
  type ScoringResult,
} from "@t3tools/plugin-thread-context/scoring-metadata";
import * as Effect from "effect/Effect";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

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
import { composerLayoutRelease, draftActionRelease } from "./uiReleases.ts";
import { act, render } from "./render";
import { accessibleName, asLocator, pressKeys } from "./browserActions";
import { within } from "@testing-library/dom";
import { commands as commands2 } from "@rstest/browser";

it.for(["standard", "compact", "mismatch"])("keeps score controls usable (%s)", async (layout) => {
  const mismatch = layout === "mismatch";
  createTestFederationHost();
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  if (mismatch) await page.viewport(900, 780);
  else await page.viewport(414, 896);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const context = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const release = scoringRelease("file:///unused-node-fixture/scoring/mf-manifest.json");
  const ui =
    layout !== "standard"
      ? {
          format: 1,
          selectedReplacement: "t3/composer-layout/compact",
          plugins: [
            { enabled: true, release: composerLayoutRelease },
            { enabled: true, release: draftActionRelease },
          ],
        }
      : undefined;
  const installed = await initializeFederatedFeaturePlugins(ui, {
    format: 1,
    plugins: [
      { enabled: true, release: context },
      { enabled: true, release },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory(`scoring-${layout}-first`, 1);
  const second = threadWithHistory(`scoring-${layout}-second`, 1);
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [
      {
        pluginId: context.pluginId,
        releaseId: mismatch ? "other-release" : context.releaseId,
        hostApiVersion: context.hostApiVersion,
        available: true,
        generation: "context-browser-generation",
        operations: context.operations,
      },
      {
        pluginId: release.pluginId,
        releaseId: mismatch ? "other-release" : release.releaseId,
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
  const contextAction = page.getByTestId("federated-thread-context");
  const send = page.getByRole("button", { name: "Submit message", exact: true });
  const checkFooter = () =>
    rs.waitFor(() => {
      expect(
        within(document.body).getByRole("button", { name: accessibleName("Attach files", true) }),
      ).toBeEnabled();
      expect(
        within(document.body).getByRole("button", { name: accessibleName("GPT-5.4", true) }),
      ).toBeEnabled();
      const queries = within(document.body);
      const controls = [
        queries.getByRole("button", { name: "Attach files" }),
        queries.getByRole("button", { name: "GPT-5.4" }),
        queries.getByTestId("federated-thread-context"),
        queries.getByTestId("federated-scoring"),
        queries.getByRole("button", { name: "Submit message" }),
        ...(layout === "standard"
          ? []
          : [queries.getByRole("button", { name: "Insert fixture draft" })]),
      ];
      const bounds = controls.map((button) => {
        const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
        const rect = button.getBoundingClientRect();
        expect(button).toBeVisible();
        expect(rect.left, label).toBeGreaterThanOrEqual(0);
        expect(rect.top, label).toBeGreaterThanOrEqual(0);
        expect(rect.right, label).toBeLessThanOrEqual(window.innerWidth);
        expect(rect.bottom, label).toBeLessThanOrEqual(window.innerHeight);
        if (!button.matches(":disabled")) {
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          expect(hit?.closest("button"), `${label} center at ${window.innerWidth}px`).toBe(button);
        }
        return { rect, label };
      });
      for (const [index, { rect, label }] of bounds.entries()) {
        for (const other of bounds.slice(index + 1)) {
          expect(
            rect.right <= other.rect.left ||
              rect.left >= other.rect.right ||
              rect.bottom <= other.rect.top ||
              rect.top >= other.rect.bottom,
            `${label} overlaps ${other.label} at ${window.innerWidth}px`,
          ).toBe(true);
        }
      }
    });

  if (mismatch) {
    await expect.element(page.getByTestId("federated-composer-compact")).toBeVisible();
    await expect.element(action).toBeDisabled();
    await expect
      .element(status)
      .toContainText("Result scores need a matching plugin release on this environment.");
    await expect
      .element(page.getByTestId("federated-thread-context-status"))
      .toContainText("Thread context needs a matching plugin release on this environment.");
    await expect.element(contextAction).toBeDisabled();
    await checkFooter();
    return;
  }

  await page.getByRole("button", { name: "Expand composer" }).click();
  await expect.element(editor).toBeFocused();
  await commands2.sendCdp("Input.insertText", { text: "Keep the result review draft" });
  if (layout === "compact") {
    await expect.element(page.getByTestId("federated-composer-compact")).toBeVisible();
  }
  await expect.element(contextAction).toBeEnabled();
  await expect.element(send).toBeEnabled();
  await expect.element(action).toBeEnabled();
  await checkFooter();
  await action.click();
  await rs.waitFor(() => expect(pending).toHaveLength(1));
  await expect.element(action).toBeDisabled();
  await expect.element(editor).toBeFocused();
  await expect.element(screen.locator.locator('[data-chat-composer-footer="true"]')).toBeVisible();
  await checkFooter();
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
  await expect
    .element(status)
    .toContainText("No result score yet. Check Plugin model use in Settings.");
  await expect.element(editor).toContainText(/Keep the result review draft/);
  await checkFooter();

  const result = {
    runId: RunId.make("scoring-browser-run"),
    checkpointId: CheckpointId.make("scoring-browser-checkpoint"),
    evidenceTruncated: false,
    score: 87,
    summary: "The result is clear and complete.",
  } satisfies typeof ScoringResult.Type;
  await action.click();
  await rs.waitFor(() => expect(pending).toHaveLength(2));
  // A read-only score never writes the draft, so an edit while it is pending survives.
  await asLocator(editor).click();
  await pressKeys("{End}");
  await commands2.sendCdp("Input.insertText", { text: " with a later edit" });
  await act(() => pending[1]!.reply(result));
  await expect.element(status).toContainText("Score 87/100: The result is clear and complete.");
  await expect.element(editor).toContainText(/Keep the result review draft with a later edit/);

  await checkFooter();
  await page.viewport(390, 844);
  await checkFooter();
  await page.viewport(360, 800);
  await checkFooter();

  await action.click();
  await rs.waitFor(() => expect(pending).toHaveLength(3));
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await rs.waitFor(() => expect(pending[2]!.finished).toBe(true));
  await act(() => pending[2]!.reply({ ...result, summary: "A stale score from another thread" }));
  await expect.element(status).not.toBeAttached();
  await action.click();
  await rs.waitFor(() => expect(pending).toHaveLength(4));
  expect(pending[3]!.input.scope.threadId).toBe(second.id);
  await act(() => pending[3]!.reply({ ...result, evidenceTruncated: true }));
  await expect
    .element(status)
    .toContainText("Score 87/100 (partial result): The result is clear and complete.");

  await action.click();
  await rs.waitFor(() => expect(pending).toHaveLength(5));
  await screen.unmount();
  await rs.waitFor(() => expect(pending[4]!.finished).toBe(true));
});

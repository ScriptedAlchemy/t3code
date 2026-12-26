import { createMemoryHistory } from "@tanstack/react-router";
import {
  PluginCommandError,
  type PluginCommandInput,
  type PluginCommandResult,
} from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import {
  transactionDomain,
  transactionRelease,
} from "@t3tools/plugin-thread-context/transaction-metadata";
import * as Effect from "effect/Effect";
import { expect, it } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  publishFeaturePlugins,
  threadWithHistory,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { composerLayoutRelease, draftActionRelease } from "./uiReleases.ts";
import { act, render } from "./render";
import { asLocator } from "./browserActions";
import { commands as commands2 } from "@rstest/browser";
import { within } from "@testing-library/dom";

it.each(["default", "compact"])("recovers a notice in the %s composer", async (layout) => {
  createTestFederationHost();
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 860);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const context = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const release = transactionRelease("file:///unused-node-fixture/transaction/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(
    layout === "compact"
      ? {
          format: 1,
          selectedReplacement: "t3/composer-layout/compact",
          plugins: [
            { enabled: true, release: composerLayoutRelease },
            { enabled: true, release: draftActionRelease },
          ],
        }
      : undefined,
    {
      format: 1,
      plugins: [
        { enabled: true, release: context },
        { enabled: true, release },
      ],
    },
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory(`transaction-first-${layout}`, 1);
  const second = threadWithHistory(`transaction-second-${layout}`, 1);
  const contextPlugin = {
    pluginId: context.pluginId,
    releaseId: context.releaseId,
    hostApiVersion: context.hostApiVersion,
    available: true,
    generation: "context-browser-generation",
    operations: context.operations,
  } as const;
  const transactionPlugin = {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    available: true,
    generation: "transaction-browser-generation",
    operations: release.operations,
    domains: [
      {
        localId: transactionDomain.localId,
        stateVersion: transactionDomain.stateVersion,
        commands: transactionDomain.commands,
      },
    ],
  } as const;
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [contextPlugin, transactionPlugin],
  });
  const requests: PluginCommandInput[] = [];
  const receipts = new Map<string, PluginCommandResult>();
  using _commands = answerRpc(WS_METHODS.pluginsCommand, (input: PluginCommandInput) => {
    requests.push(input);
    if (requests.length === 2 || requests.length === 3) {
      return Effect.fail(
        new PluginCommandError({
          requestId: input.requestId,
          commandId: input.commandId,
          code: requests.length === 2 ? "forbidden" : "command-conflict",
          retryable: false,
        }),
      );
    }
    const previous = receipts.get(input.commandId);
    if (previous !== undefined)
      return Effect.succeed({ ...previous, requestId: input.requestId, replayed: true });
    const result = {
      requestId: input.requestId,
      commandId: input.commandId,
      value: { count: input.scope.threadId === second.id ? 1 : receipts.size + 1 },
      revision: input.scope.threadId === second.id ? 1 : receipts.size * 2 + 1,
      replayed: false,
    };
    receipts.set(input.commandId, result);
    return requests.length === 1
      ? Effect.fail(
          new PluginCommandError({
            requestId: input.requestId,
            commandId: input.commandId,
            code: "deadline",
            retryable: true,
          }),
        )
      : Effect.succeed(result);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _screen = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    // AppRoot owns the router and connection.
    router: false,
  });
  const action = page.getByTestId("federated-transaction");
  const editor = page.getByTestId("composer-editor");
  const status = page.getByTestId("federated-transaction-status");
  const attachment = page.getByRole("img", { name: "retained.png", exact: true });
  const attach = page.getByRole("button", { name: "Attach files", exact: true });
  const checkComposer = async (width: number, posting: "enabled" | "disabled" = "enabled") => {
    await page.viewport(width, 860);
    await expect.element(editor).toContainText(/Keep this draft unchanged/);
    await expect.element(attachment).toBeVisible();
    if (width < 640) await expect.element(editor).toBeFocused();
    await attach.click();
    const queries = within(document.body);
    const controls = [
      queries.getByRole("button", { name: "Attach files" }),
      queries.getByRole("button", { name: "GPT-5.4" }),
      queries.getByRole("button", { name: "Insert thread context" }),
      queries.getByRole("button", { name: "Submit message" }),
    ];
    if (layout === "compact") {
      await expect.element(page.getByTestId("federated-composer-compact")).toBeVisible();
      controls.push(queries.getByRole("button", { name: "Insert fixture draft" }));
    }
    const post = queries.getByTestId("federated-transaction");

    for (const button of [...controls, post]) {
      const { left, right, top, bottom } = button.getBoundingClientRect();
      expect(left, button.textContent).toBeGreaterThanOrEqual(0);
      expect(right, button.textContent).toBeLessThanOrEqual(width);
      if (button === post && posting === "disabled") {
        await expect.element(button).toBeVisible();
        await expect.element(button).toBeDisabled();
        continue;
      }
      await expect.element(button).toBeEnabled();
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      expect(hit?.closest("button"), button.textContent).toBe(button);
    }
  };
  await expect.element(action).toBeEnabled();
  await asLocator(editor).click();
  await commands2.sendCdp("Input.insertText", { text: "Keep this draft unchanged" });
  const clipboardData = new DataTransfer();
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    ),
    (char) => char.charCodeAt(0),
  );
  clipboardData.items.add(new File([png], "retained.png", { type: "image/png" }));
  within(document.body)
    .getByTestId("composer-editor")
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  for (const plugins of [
    [contextPlugin],
    [contextPlugin, { ...transactionPlugin, releaseId: "other" }],
  ]) {
    await act(() => publishFeaturePlugins(plugins));
    await expect.element(status).toContainText("Publishing unavailable.");
    for (const width of [320, 360, 390]) await checkComposer(width, "disabled");
    await act(() => publishFeaturePlugins([contextPlugin, transactionPlugin]));
    await expect.element(action).toBeEnabled();
  }
  expect(requests).toHaveLength(0);
  await expect.element(action).toHaveAccessibleName("Post notice");
  for (const width of [360, 390, 320]) await checkComposer(width);
  await action.click();
  await expect.element(action).toHaveAccessibleName("Retry notice");
  await expect.element(status).toContainText("May be saved.");
  for (const width of [320, 360, 390, 414, 1280]) {
    await checkComposer(width);
    await action.click({ trial: true });
  }
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    domainId: transactionDomain.localId,
    generation: "transaction-browser-generation",
    commandName: "record",
    commandVersion: "1",
    scope: { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: first.id },
    input: {},
  });
  await action.click();
  await expect.element(status).toContainText("No access.");
  await expect.element(action).toContainText("Retry notice");
  expect(requests).toHaveLength(2);
  await action.click();
  await expect.element(status).toContainText("Could not confirm.");
  await expect.element(action).toHaveAccessibleName("Retry notice");
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toContainText("Post notice");
  await expect.element(status).not.toBeAttached();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${first.id}` }));
  await expect.element(action).toContainText("Retry notice");
  expect(requests).toHaveLength(3);
  await action.click();
  await expect.element(status).toContainText("Already posted.");
  await checkComposer(1280);
  expect(requests).toHaveLength(4);
  expect(new Set(requests.map((request) => request.commandId)).size).toBe(1);
  expect(new Set(requests.map((request) => request.requestId)).size).toBe(4);
  await action.click();
  await expect.element(status).toContainText("Notice 2 posted.");
  expect(requests).toHaveLength(5);
  expect(requests[4]?.commandId).not.toBe(requests[0]?.commandId);
  await checkComposer(1280);
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(status).not.toBeAttached();
  await action.click();
  await expect.element(status).toContainText("Notice 1 posted.");
  expect(requests).toHaveLength(6);
  expect(requests[5]?.scope.threadId).toBe(second.id);
  expect(requests[5]?.commandId).not.toBe(requests[4]?.commandId);
});

import { createMemoryHistory } from "@tanstack/react-router";
import {
  WS_METHODS,
  PluginCommandError,
  type PluginCommandInput,
  type PluginCommandResult,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import {
  transactionDomain,
  transactionRelease,
} from "@t3tools/plugin-thread-context/transaction-metadata";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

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
  threadWithHistory,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

it("confirms an uncertain command with the original ID and preserves the draft", async () => {
  createTestFederationHost();
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(414, 860);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const context = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const release = transactionRelease("file:///unused-node-fixture/transaction/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [
      { enabled: true, release: context },
      { enabled: true, release },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory("transaction-first", 1);
  const second = threadWithHistory("transaction-second", 1);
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
        generation: "transaction-browser-generation",
        operations: release.operations,
        domains: [
          {
            localId: transactionDomain.localId,
            stateVersion: transactionDomain.stateVersion,
            commands: transactionDomain.commands,
          },
        ],
      },
    ],
  });
  const requests: PluginCommandInput[] = [];
  const receipts = new Map<string, PluginCommandResult>();
  using _commands = answerRpc(WS_METHODS.pluginsCommand, (input: PluginCommandInput) => {
    requests.push(input);
    if (requests.length === 2) {
      return Effect.fail(
        new PluginCommandError({
          requestId: input.requestId,
          commandId: input.commandId,
          code: "forbidden",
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
  const contextAction = page.getByTestId("federated-thread-context");
  const editor = page.getByTestId("composer-editor");
  const status = page.getByTestId("federated-transaction-status");
  const attachment = page.getByRole("img", { name: "retained.png", exact: true });
  const attach = page.getByRole("button", { name: "Attach files", exact: true });
  const submit = page.getByRole("button", { name: "Submit message", exact: true });
  const checkComposer = async () => {
    await expect.element(editor).toMatchTextContent(/Keep this draft unchanged/);
    await expect.element(attachment).toBeVisible();
    for (const control of [
      attach,
      page.getByRole("button", { name: "GPT-5.4", exact: true }),
      contextAction,
      action,
      submit,
    ]) {
      await expect.element(control).toBeEnabled();
      const button = control.element();
      const { left, top, width, height } = button.getBoundingClientRect();
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + width).toBeLessThanOrEqual(window.innerWidth);
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      expect(hit?.closest("button"), button.textContent).toBe(button);
    }
  };
  await page.getByRole("button", { name: "Expand composer" }).click();
  await expect.element(action).toBeEnabled();
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Keep this draft unchanged" });
  const clipboardData = new DataTransfer();
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    ),
    (char) => char.charCodeAt(0),
  );
  clipboardData.items.add(new File([png], "retained.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await checkComposer();
  await action.click();
  await expect.element(action).toHaveTextContent("Retry notice");
  await expect.element(status).toHaveTextContent("May be saved.");
  await checkComposer();
  await page.viewport(1280, 860);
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
  await expect.element(status).toHaveTextContent("No access.");
  await expect.element(action).toHaveTextContent("Retry notice");
  expect(requests).toHaveLength(2);
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toHaveTextContent("Post notice");
  await expect.element(status).not.toBeInTheDocument();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${first.id}` }));
  await expect.element(action).toHaveTextContent("Retry notice");
  expect(requests).toHaveLength(2);
  await action.click();
  await expect.element(status).toHaveTextContent("Already posted.");
  await checkComposer();
  expect(requests).toHaveLength(3);
  expect(new Set(requests.map((request) => request.commandId)).size).toBe(1);
  expect(new Set(requests.map((request) => request.requestId)).size).toBe(3);
  await action.click();
  await expect.element(status).toHaveTextContent("Notice 2 posted.");
  expect(requests).toHaveLength(4);
  expect(requests[3]?.commandId).not.toBe(requests[0]?.commandId);
  await checkComposer();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(status).not.toBeInTheDocument();
  await action.click();
  await expect.element(status).toHaveTextContent("Notice 1 posted.");
  expect(requests).toHaveLength(5);
  expect(requests[4]?.scope.threadId).toBe(second.id);
  expect(requests[4]?.commandId).not.toBe(requests[3]?.commandId);
});

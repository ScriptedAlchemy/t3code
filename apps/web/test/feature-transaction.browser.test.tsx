import { featureOperationCatalog } from "@t3tools/plugin-api/feature-release";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  WS_METHODS,
  PluginCommandError,
  type PluginCommandInput,
  type PluginCommandResult,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  transactionDomain,
  transactionRelease,
} from "@t3tools/plugin-thread-context/transaction-metadata";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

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
  type FakeDriver,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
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

it("confirms an uncertain command with the original ID and preserves the draft", async () => {
  createTestFederationHost();
  const release = transactionRelease("file:///unused-node-fixture/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  const first = threadWithHistory("transaction-first", 1);
  const second = threadWithHistory("transaction-second", 1);
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        available: true,
        generation: "transaction-browser-generation",
        ...featureOperationCatalog(release.operations),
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
      value: { count: receipts.size + 1 },
      revision: 1,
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
  // AppRoot owns the router and connection.
  await using _screen = await render(<AppRoot router={router} />, { router: false });
  const action = page.getByTestId("federated-transaction");
  const editor = page.getByTestId("composer-editor");
  await expect.element(action).toBeEnabled();
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Keep this draft unchanged" });
  await action.click();
  await expect.element(action).toHaveTextContent("Confirm notice");
  await expect
    .element(page.getByTestId("federated-transaction-status"))
    .toHaveTextContent(
      "The notice may have been saved. Confirm the result to avoid publishing twice.",
    );
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    domainId: transactionDomain.localId,
    generation: "transaction-browser-generation",
    commandName: "record",
    commandVersion: "1",
    scope: { environmentId: ENVIRONMENT_ID, threadId: first.id },
    input: {},
  });
  await action.click();
  await expect
    .element(page.getByTestId("federated-transaction-status"))
    .toHaveTextContent("This session cannot publish notices.");
  await expect.element(action).toHaveTextContent("Confirm notice");
  await expect.element(editor).toMatchTextContent(/Keep this draft unchanged/);
  await action.click();
  await expect
    .element(page.getByTestId("federated-transaction-status"))
    .toHaveTextContent("The previous notice was already published.");
  await expect.element(editor).toMatchTextContent(/Keep this draft unchanged/);
  expect(requests).toHaveLength(3);
  expect(requests[2]?.commandId).toBe(requests[0]?.commandId);
  expect(requests[2]?.requestId).not.toBe(requests[0]?.requestId);
  await action.click();
  await expect
    .element(page.getByTestId("federated-transaction-status"))
    .toHaveTextContent("Notice 2 published.");
  expect(requests).toHaveLength(4);
  expect(requests[3]?.commandId).not.toBe(requests[0]?.commandId);
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(action).toBeEnabled();
  await action.click();
  await expect
    .element(page.getByTestId("federated-transaction-status"))
    .toHaveTextContent("Notice 3 published.");
  expect(requests).toHaveLength(5);
  expect(requests[4]?.scope.threadId).toBe(second.id);
  expect(requests[4]?.commandId).not.toBe(requests[3]?.commandId);
});

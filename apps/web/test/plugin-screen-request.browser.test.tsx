import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import type { PluginOperationInput, ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import type { PluginScreenView } from "@t3tools/contracts/pluginScreens";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { expect, it } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import "~/components/ChatView";
import { openPluginScreen } from "~/components/plugins/pluginScreenNavigation";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  publishFeaturePlugins,
  threadWithHistory,
} from "./fakeEnvironment";
import { openApp } from "./openApp";
import { act } from "./render";
import { pressKeys } from "./browserActions";

const pending: OrchestrationV2RuntimeRequest = {
  id: RuntimeRequestId.make("wanted"),
  nodeId: NodeId.make("node-wanted"),
  kind: "command",
  status: "pending",
  providerTurnId: null,
  nativeRequestRef: null,
  responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
  resolvedAt: null,
};
const plugin: ServerFeaturePlugin = {
  pluginId: "example/squad",
  releaseId: "v1",
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  generation: "active",
  available: true,
  operations: [{ localId: "read", version: "1", scope: "project", access: "read" }],
  screens: [{ localId: "squad", title: "Squad", operationId: "read", placements: ["sidebar"] }],
  projectExecutionEvidence: { includeArchived: false },
};

it("opens a row's pending request over the screen, and follows its link where it cannot", async () => {
  await page.viewport(1360, 900);
  const shown = threadWithHistory("screen-origin", 1);
  const owner = { ...threadWithHistory("screen-owner", 1), runtimeRequests: [pending] };
  using _environment = installFakeEnvironment([shown, owner], { featurePlugins: [plugin] });
  using _membership = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    ({ threadIds }: { threadIds: ThreadId[] }) =>
      Effect.succeed(
        Object.fromEntries(threadIds.map((id) => [id, { title: id, projectId: PROJECT_ID }])),
      ),
  );
  const row = (label: string, requestId: string) => ({
    kind: "link" as const,
    label,
    screenId: "squad",
    parameters: { agent: label },
    request: { threadId: owner.id, requestId: RuntimeRequestId.make(requestId) },
  });
  using _reads = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    const { agent } = (input.input as { parameters: { agent?: string } }).parameters;
    const view: PluginScreenView = {
      sections: [
        {
          items:
            agent === undefined
              ? [row("Alfie is waiting", "wanted"), row("Berta was answered", "gone")]
              : [{ kind: "text", text: `${agent} in its thread` }],
        },
      ],
    };
    return Effect.succeed({ requestId: input.requestId, value: view });
  });
  const path = `/${ENVIRONMENT_ID}/${shown.id}`;
  await using app = await openApp(path);
  await expect.element(app.getByText(shown.title).first()).toBeVisible();
  const open = () =>
    act(() =>
      openPluginScreen(
        {
          environmentId: ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          pluginId: plugin.pluginId,
          releaseId: plugin.releaseId,
          generation: "active",
          screenId: "squad",
          placement: "sidebar",
        },
        app.router,
      ),
    );
  await open();
  const alfie = page.getByRole("button", { name: "Alfie is waiting" });
  await alfie.click();
  const approval = page.getByRole("group", { name: "Command approval" });
  await expect.element(approval).toBeFocused();
  expect(app.router.history.location.pathname).toBe(path);
  await pressKeys("{Escape}");
  await expect.element(approval).not.toBeAttached();
  await expect.element(alfie).toBeFocused();

  // Nothing waits under this id any more.
  await page.getByRole("button", { name: "Berta was answered" }).click();
  await expect.element(page.getByText("Unavailable", { exact: true })).toBeVisible();
  await expect.element(approval).not.toBeAttached();
  await expect.element(alfie).toBeVisible();

  // A release that may not read the project's threads has no request to open, so its row is a link.
  const { projectExecutionEvidence: _, ...unread } = plugin;
  await act(() => publishFeaturePlugins([unread]));
  await alfie.click();
  await expect.element(page.getByText("Alfie is waiting in its thread")).toBeVisible();
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

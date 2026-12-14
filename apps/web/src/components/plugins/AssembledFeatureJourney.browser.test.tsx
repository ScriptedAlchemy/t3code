import { createMemoryHistory } from "@tanstack/react-router";
import {
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  RuntimeRequestId,
  TurnItemId,
  WS_METHODS,
  type OrchestrationV2RuntimeRequest,
  type PluginOperationInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { defineFeatureCommand } from "@t3tools/plugin-api/feature-domain";
import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { PluginPageProps, WorkspaceActionResult } from "@t3tools/plugin-api/ui";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { HostFeatureClientProvider } from "~/federation/featureClient";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { pluginPageLink } from "./pluginPageNavigation";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const identity = {
  pluginId: "example/feature-journey",
  releaseId: "v1",
  hostApiVersion: "1",
} as const;
const contribution = {
  localId: "project",
  kind: "navigation.page",
  title: "Project",
  order: 0,
} as const;
const address = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID };
const path = "src/workshop.ts";
const contents = "first\nsecond\nthird";
const checkoutDigest = "1".repeat(64);
const sha256 = "796c06772295d9604559518dc7fd2e3a2bc14970902a6fda43d636b29d6b27fc";
const decisionRead = {
  localId: "decision-search",
  version: "1",
  scope: "thread",
  access: "read",
} as const;
const readDecision = defineFeatureOperation({
  ...decisionRead,
  input: Schema.Struct({ revision: Schema.Number }),
  output: Schema.Struct({ note: Schema.String, path: Schema.String, sha256: Schema.String }),
  error: Schema.Never,
});

function withApproval(thread: FakeThread, name: string): FakeThread {
  const item = thread.items.at(-1)!;
  const request = {
    id: RuntimeRequestId.make(name),
    kind: "command",
    nodeId: NodeId.make(name + "-node"),
    providerTurnId: null,
    nativeRequestRef: null,
    status: "pending",
    responseCapability: { type: "not_resumable", reason: "Provider session ended" },
    createdAt: item.updatedAt,
    resolvedAt: null,
  } satisfies OrchestrationV2RuntimeRequest;
  return {
    ...thread,
    runtimeRequests: [...(thread.runtimeRequests ?? []), request],
    items: [
      ...thread.items,
      {
        type: "approval_request",
        requestKind: "command",
        prompt: name,
        threadId: thread.id,
        runId: item.runId,
        nodeId: request.nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        startedAt: item.updatedAt,
        completedAt: null,
        updatedAt: item.updatedAt,
        id: TurnItemId.make(name + "-item"),
        status: "waiting",
        ordinal: item.ordinal + 1,
        requestId: request.id,
      },
    ],
  };
}

it("opens the selected child's exact approval and digest-checked source, then reads its cited decision", async () => {
  const root = threadWithHistory("journey-root", 1);
  const child = withApproval(
    withApproval(
      { ...threadWithHistory("journey-child", 1), sideChatOf: root.id },
      "other-approval",
    ),
    "exact-approval",
  );
  const scope = { ...address, threadId: child.id };
  const requestId = child.runtimeRequests!.at(-1)!.id;
  const checkout = "/workspace/render";
  const decision = { note: "Preserve the existing result order", path, sha256 };
  const read = vi.fn();
  const outcome = vi.fn<(result: WorkspaceActionResult) => void>();
  const openedSource = vi.fn();
  const decisionResultKey = "decision:7:01234567";

  function Decision() {
    const client = useFeatureClient();
    const [citation, setCitation] = useState<typeof decision>();
    return (
      <>
        <button
          type="button"
          onClick={() => {
            void client
              .invoke(identity, readDecision, { revision: 7 }, { scope })
              .then((result) => {
                if (result.ok) setCitation(result.value);
              });
          }}
        >
          Read cited decision
        </button>
        {citation && (
          <output>
            {citation.note} · {citation.path} · {citation.sha256}
          </output>
        )}
      </>
    );
  }

  function ProjectPage({ actions, resultKey }: PluginPageProps) {
    const { openRuntimeRequest, openSource } = actions ?? {};
    if (resultKey === decisionResultKey) return <Decision />;
    return (
      <section aria-label="Selected child">
        <h2>{child.title}</h2>
        <button
          type="button"
          disabled={!openRuntimeRequest}
          onClick={() => {
            void openRuntimeRequest?.({ kind: "runtime-request", ...scope, requestId }).then(
              outcome,
            );
          }}
        >
          Inspect exact approval
        </button>
        <button
          type="button"
          disabled={!openSource}
          onClick={() => {
            void openSource?.({
              ...scope,
              kind: "workspace",
              path,
              line: 2,
              checkoutDigest,
              sha256,
            }).then(openedSource);
          }}
        >
          Inspect owning source
        </button>
      </section>
    );
  }

  const installation = await initializeFederatedFeaturePlugins(
    undefined,
    {
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            format: 29,
            ...identity,
            ...featureHostCompatibility,
            operations: [decisionRead],
            contributions: [contribution],
            projectWorkers: [{ localId: "reader", version: 1, evidence: { version: "2" } }],
            artifacts: {
              node: { entry: "file:///plugins/journey/mf-manifest.json", expose: "./feature" },
              web: { entry: "/federation/journey/mf-manifest.json", expose: "./ui" },
            },
          },
        },
      ],
    },
    async (release) => ({
      uiPlugin: {
        ...release,
        target: "web",
        contributions: [{ ...contribution, Component: ProjectPage }],
      },
    }),
  );
  using _installation = { [Symbol.dispose]: installation.dispose };
  using _environment = installFakeEnvironment([root, child], {
    featurePlugins: [
      { ...identity, operations: [decisionRead], available: true, generation: "journey" },
    ],
  });
  using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
    Effect.succeed({ [child.id]: { title: child.title, projectId: PROJECT_ID } }),
  );
  using _checkout = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({
      thread: { id: child.id, projectId: PROJECT_ID, deletedAt: null, worktreePath: checkout },
    }),
  );
  using _file = answerRpc(
    WS_METHODS.projectsReadFile,
    (input: { cwd: string; relativePath: string }) => {
      if (input.relativePath !== path)
        return Effect.succeed({
          relativePath: input.relativePath,
          exists: false,
          contents: "",
          byteLength: 0,
          truncated: false,
        });
      read(input.cwd, input.relativePath);
      return Effect.succeed({
        relativePath: input.relativePath,
        sourceIdentity: { checkoutDigest, sha256 },
        contents,
        byteLength: contents.length,
        truncated: false,
      });
    },
  );
  using _decision = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    expect(input).toMatchObject({
      pluginId: identity.pluginId,
      releaseId: identity.releaseId,
      generation: "journey",
      operationId: "decision-search",
      scope,
      input: { revision: 7 },
    });
    return Effect.succeed({ requestId: input.requestId, value: decision });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${root.id}`] }),
  );
  await router.load();
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  // AppRoot owns the router and locale.
  await using screen = await render(<AppRoot router={router} />, { router: false, locale: false });
  await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
  const projectPage = { id: identity.pluginId + "/project", kind: "navigation.page" } as const;
  await act(() => router.navigate(pluginPageLink(projectPage, address)));
  const origin = router.state.location.href;
  const approval = screen.getByRole("button", { name: "Inspect exact approval" });
  await expect.element(approval).toBeEnabled();
  await act(() => (approval.element() as HTMLElement).focus());
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(outcome).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
    expect(document.activeElement?.getAttribute("data-runtime-request-id")).toBe(requestId);
  });
  await act(() => router.history.back());
  await expect.element(screen.getByRole("heading", { name: child.title })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Inspect owning source" })).toBeEnabled();
  await screen.getByRole("button", { name: "Inspect owning source" }).click();
  await vi.waitFor(() =>
    expect(openedSource).toHaveBeenCalledExactlyOnceWith({ status: "completed" }),
  );
  await expect.element(page.getByRole("dialog", { name: /workshop.ts:2/ })).toBeVisible();
  await vi.waitFor(() => {
    expect(
      document
        .querySelector('[role="dialog"] diffs-container')
        ?.shadowRoot?.querySelector('[data-file-link-reveal][data-line="2"]')?.textContent,
    ).toContain("second");
  });
  expect(read).toHaveBeenCalledWith(checkout, path);
  for (const args of read.mock.calls) expect(args).toEqual([checkout, path]);
  await userEvent.keyboard("{Escape}");
  await act(() => router.history.back());
  await expect.element(approval).toBeEnabled();
  await act(() => router.navigate(pluginPageLink(projectPage, scope, decisionResultKey)));
  await screen.getByRole("button", { name: "Read cited decision" }).click();
  await expect.element(screen.getByText(`${decision.note} · ${path} · ${sha256}`)).toBeVisible();
  await act(() => router.history.back());
  await expect.element(approval).toBeEnabled();
  expect(router.state.location.href).toBe(origin);
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});

it("keeps the mounted review read-only and cancels an outstanding read when its owner closes", async () => {
  const child = threadWithHistory("review-owner", 1);
  const scope = { ...address, threadId: child.id };
  const { input, output, error } = readDecision;
  const command = defineFeatureCommand({ localId: "remember", version: "1", input, output, error });
  using _environment = installFakeEnvironment([child], {
    featurePlugins: [
      {
        ...identity,
        available: true,
        generation: "review",
        operations: [decisionRead],
        domains: [{ localId: "knowledge", stateVersion: 1, commands: [command] }],
      },
    ],
  });
  const started = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const read = vi.fn(() => {
    started.resolve();
    return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())));
  });
  const write = vi.fn(() => Effect.die("unexpected write"));
  using _read = answerRpc(WS_METHODS.pluginsInvoke, read);
  using _write = answerRpc(WS_METHODS.pluginsCommand, write);
  const capture = vi.fn<(client: ReturnType<typeof useFeatureClient>) => void>();

  function Review() {
    const client = useFeatureClient();
    return (
      <button
        type="button"
        disabled={!client.availability(identity, readDecision, scope).available}
        onClick={() => capture(client)}
      >
        Read review evidence
      </button>
    );
  }

  // This test exercises only a mounted feature client and uses no router.
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HostFeatureClientProvider scope={scope} readOnly>
        <Review />
      </HostFeatureClientProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );
  await screen.getByRole("button", { name: "Read review evidence" }).click();
  const [client] = capture.mock.calls[0]!;
  const options = { scope, commandId: "forbidden-write" };
  await expect(
    client.command(identity, "knowledge", command, { revision: 7 }, options),
  ).resolves.toMatchObject({ ok: false, code: "forbidden" });
  expect(write).not.toHaveBeenCalled();

  const invoke = () => client.invoke(identity, readDecision, { revision: 7 }, { scope });
  const pending = invoke();
  await started.promise;
  await screen.unmount();
  await expect(pending).resolves.toMatchObject({ ok: false, code: "cancelled" });
  await interrupted.promise;
  await expect(invoke()).resolves.toMatchObject({ ok: false, code: "cancelled" });
  expect(read).toHaveBeenCalledTimes(1);
});

import { createInstance } from "@module-federation/runtime";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  WS_METHODS,
  type PluginCommandInput,
  type PluginCommandResult,
  type PluginSubscriptionFrame,
  type PluginSubscriptionInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { useFeatureClient } from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import { draftActionRelease } from "@t3tools/plugin-draft-action/release";
import {
  indexDomain,
  indexIdentity,
  indexRelease,
  indexSubscription,
  type IndexState,
} from "@t3tools/plugin-index-progress/metadata";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as RpcClientError from "effect/rpc/RpcClientError";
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

async function loadFixture(release: UiPluginRelease, index: number) {
  const name = `index_browser_remote_${index}`;
  const runtime = createInstance({
    name: `index_browser_host_${index}`,
    remotes: [{ name, entry: new URL(release.artifacts.web.entry, window.location.href).href }],
    shared: uiClientShares,
    shareStrategy: "loaded-first",
  });
  const remote = await runtime.loadRemote<FixtureModule>(
    `${name}/${release.artifacts.web.expose.slice(2)}`,
  );
  if (release.pluginId === indexIdentity.pluginId) {
    expect(remote?.runtimeIdentity.useState).toBe(useState);
    expect(remote?.runtimeIdentity.useComposerController).toBe(useComposerController);
    expect(remote?.runtimeIdentity.ComposerParts).toBe(ComposerParts);
    expect(remote?.runtimeIdentity.useFeatureClient).toBe(useFeatureClient);
  }
  return remote;
}

it("streams the emitted index UI, resumes and resyncs without editing the draft or cancelling work on navigation", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(414, 896);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const release = indexRelease("file:///unused-node-fixture/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(
    {
      format: 1,
      selectedReplacement: "t3/composer-layout/compact",
      plugins: [
        { enabled: true, release: composerLayoutRelease() },
        { enabled: true, release: draftActionRelease() },
      ],
    },
    { format: 1, plugins: [{ enabled: true, release }] },
    loadFixture,
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory("index-first", 1);
  const second = threadWithHistory("index-second", 1);
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [
      {
        ...indexIdentity,
        available: true,
        generation: "index-browser-generation",
        operations: release.operations,
        domains: [
          {
            localId: indexDomain.localId,
            stateVersion: indexDomain.stateVersion,
            commands: indexDomain.commands,
          },
        ],
        subscriptions: [indexSubscription],
      },
    ],
  });
  const idle: IndexState = { epoch: 0, status: "idle", completed: 0, total: 0, symbols: 0 };
  const states = new Map<string, { readonly state: IndexState; readonly revision: number }>();
  const read = (threadId: string) => states.get(threadId) ?? { state: idle, revision: 0 };
  const observations: Array<{
    readonly input: PluginSubscriptionInput;
    readonly emit: (frame: PluginSubscriptionFrame) => boolean;
    readonly disconnect: () => void;
    readonly closed: Promise<void>;
    active: boolean;
  }> = [];
  const resumed = Promise.withResolvers<PluginSubscriptionInput>();
  const resynced = Promise.withResolvers<PluginSubscriptionInput>();
  let expirySent = false;
  const frame = (
    input: PluginSubscriptionInput,
    type: "snapshot" | "resume" | "update",
  ): PluginSubscriptionFrame => {
    const current = read(input.scope.threadId);
    return {
      type,
      requestId: input.requestId,
      cursor: `${input.scope.threadId}-${current.revision}`,
      snapshot: {
        pluginId: indexIdentity.pluginId,
        domainId: indexDomain.localId,
        scope: input.scope,
        stateVersion: 1,
        revision: current.revision,
        state: current.state,
        relations: [],
      },
      events: [],
    };
  };
  const commit = (threadId: string, state: IndexState) => {
    states.set(threadId, { state, revision: read(threadId).revision + 1 });
    for (const observer of observations)
      if (observer.active && observer.input.scope.threadId === threadId)
        observer.emit(frame(observer.input, "update"));
  };
  using _subscriptions = answerRpc(WS_METHODS.pluginsSubscribe, (input: PluginSubscriptionInput) =>
    Stream.callback<PluginSubscriptionFrame, RpcClientError.RpcClientError>((queue) =>
      Effect.gen(function* () {
        const closed = Promise.withResolvers<void>();
        const observer = {
          input,
          emit: (update: PluginSubscriptionFrame) => Queue.offerUnsafe(queue, update),
          disconnect: () => {
            Queue.failCauseUnsafe(
              queue,
              Cause.fail(
                new RpcClientError.RpcClientError({
                  reason: new RpcClientError.RpcClientDefect({
                    message: "stream closed",
                    cause: new Error("stream closed"),
                  }),
                }),
              ),
            );
          },
          closed: closed.promise,
          active: true,
        };
        observations.push(observer);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            observer.active = false;
            closed.resolve();
          }),
        );
        if (input.cursor !== undefined && !expirySent) {
          expirySent = true;
          resumed.resolve(input);
          observer.emit({ type: "resync", requestId: input.requestId, reason: "expired" });
        } else {
          observer.emit(frame(input, input.cursor === undefined ? "snapshot" : "resume"));
          if (expirySent && input.scope.threadId === first.id) resynced.resolve(input);
        }
      }),
    ),
  );
  const commands: PluginCommandInput[] = [];
  const firstCommand = Promise.withResolvers<() => void>();
  using _commands = answerRpc(WS_METHODS.pluginsCommand, (input: PluginCommandInput) =>
    Effect.callback<PluginCommandResult>((resume) => {
      commands.push(input);
      const current = read(input.scope.threadId).state;
      const state: IndexState =
        input.commandName === "start"
          ? { epoch: current.epoch + 1, status: "running", completed: 0, total: 3, symbols: 0 }
          : { ...current, epoch: current.epoch + 1, status: "cancelled" };
      commit(input.scope.threadId, state);
      const respond = () =>
        resume(
          Effect.succeed({
            requestId: input.requestId,
            commandId: input.commandId,
            value: { epoch: state.epoch },
            revision: read(input.scope.threadId).revision,
            replayed: false,
          }),
        );
      if (commands.length === 1) firstCommand.resolve(respond);
      else respond();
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
  const action = page.getByTestId("federated-index");
  const status = page.getByTestId("federated-index-status");
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Keep the indexing draft" });
  await expect.element(page.getByTestId("federated-composer-layout")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Insert fixture draft", exact: true }))
    .toBeVisible();
  await expect.element(action).toBeEnabled();
  await expect.element(status).toHaveTextContent("Fixture index ready");
  const original = observations.find(
    (observer) => observer.active && observer.input.scope.threadId === first.id,
  )!;
  expect(original.input).toMatchObject({
    generation: "index-browser-generation",
    subscriptionId: "progress",
    subscriptionVersion: "1",
  });
  await action.click();
  const finishFirst = await firstCommand.promise;
  await expect.element(action).toBeDisabled();
  await expect.element(editor).toHaveFocus();
  await act(finishFirst);
  await expect.element(action).toHaveTextContent("Stop indexing");
  await act(() =>
    commit(first.id, { epoch: 1, status: "running", completed: 1, total: 3, symbols: 2 }),
  );
  await expect.element(status).toHaveTextContent("Index progress 1/3 files");
  expect(
    observations.filter((observer) => observer.input.scope.threadId === first.id),
  ).toHaveLength(1);
  await act(() => original.disconnect());
  expect((await resumed.promise).cursor).toBe(`${first.id}-2`);
  expect((await resynced.promise).cursor).toBeUndefined();
  await expect.element(status).toHaveTextContent("Index progress 1/3 files");
  await act(() =>
    commit(first.id, { epoch: 1, status: "failed", completed: 1, total: 3, symbols: 2 }),
  );
  await expect.element(status).toHaveTextContent("Index failed. Start again to retry.");
  await expect.element(action).toHaveTextContent("Retry index");
  await expect.element(action).toBeEnabled();
  await action.click();
  await expect.element(action).toHaveTextContent("Stop indexing");
  await act(() =>
    commit(first.id, { epoch: 2, status: "completed", completed: 3, total: 3, symbols: 7 }),
  );
  await expect.element(status).toHaveTextContent("Indexed 3/3 files · 7 symbols");
  await expect.element(editor).toMatchTextContent(/Keep the indexing draft/);
  await expect.element(editor).toHaveFocus();
  await expect
    .element(page.getByRole("button", { name: "Submit message", exact: true }))
    .toBeEnabled();
  await page.screenshot({ path: "__screenshots__/index-mobile-complete.png" });

  await action.click();
  await expect.element(action).toHaveTextContent("Stop indexing");
  const observingWork = observations.find(
    (observer) => observer.active && observer.input.scope.threadId === first.id,
  )!;
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await observingWork.closed;
  await userEvent.click(editor);
  await expect.element(status).toHaveTextContent("Fixture index ready");
  expect(read(first.id).state.status).toBe("running");
  expect(commands.map((command) => command.commandName)).toEqual(["start", "start", "start"]);
  await act(() => {
    observingWork.emit(frame(observingWork.input, "update"));
  });
  await expect.element(status).toHaveTextContent("Fixture index ready");
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${first.id}` }));
  await userEvent.click(editor);
  await expect.element(action).toHaveTextContent("Stop indexing");
  await expect.element(editor).toMatchTextContent(/Keep the indexing draft/);
  await action.click();
  await expect.element(status).toHaveTextContent("Stopped after 0/3 files");
  expect(commands.map((command) => command.commandName)).toEqual([
    "start",
    "start",
    "start",
    "cancel",
  ]);
  const last = observations.find(
    (observer) => observer.active && observer.input.scope.threadId === first.id,
  )!;
  await screen.unmount();
  await last.closed;
  expect(commands).toHaveLength(4);
});

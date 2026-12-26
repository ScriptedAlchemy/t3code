import { within } from "@testing-library/dom";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  PluginCommandError,
  type PluginCommandInput,
  type PluginCommandResult,
  type PluginSubscriptionFrame,
  type PluginSubscriptionInput,
} from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import {
  indexDomain,
  indexIdentity,
  indexRelease,
  indexSubscription,
  type IndexState,
} from "@t3tools/plugin-thread-context/index-metadata";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as RpcClientError from "effect/rpc/RpcClientError";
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
import { act, render } from "./render";
import { commands as commands2 } from "@rstest/browser";
import { asLocator } from "./browserActions";

it.each([
  { width: 320, withContext: false },
  { width: 414, withContext: true },
])(
  "keeps composer controls and the draft usable through index recovery and navigation at $width px",
  exerciseIndex,
);

async function exerciseIndex({ width, withContext }: { width: number; withContext: boolean }) {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, 896);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  createTestFederationHost();
  const context = threadContextRelease("file:///unused-node-fixture/mf-manifest.json");
  const release = indexRelease("file:///unused-node-fixture/index/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [
      ...(withContext ? [{ enabled: true, release: context }] : []),
      { enabled: true, release },
    ],
  });
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory(`index-first-${width}`, 1);
  const second = threadWithHistory(`index-second-${width}`, 1);
  const contextPlugin = {
    pluginId: context.pluginId,
    releaseId: context.releaseId,
    hostApiVersion: context.hostApiVersion,
    available: true,
    generation: "context-browser-generation",
    operations: context.operations,
  };
  using _environment = installFakeEnvironment([first, second], {
    featurePlugins: [
      ...(withContext ? [contextPlugin] : []),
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
  const receipts = new Map<string, number>();
  const firstCommand = Promise.withResolvers<() => void>();
  using _commands = answerRpc(WS_METHODS.pluginsCommand, (input: PluginCommandInput) =>
    Effect.callback<PluginCommandResult, PluginCommandError>((resume) => {
      commands.push(input);
      if (commands.length === 3) {
        resume(
          Effect.fail(
            new PluginCommandError({
              requestId: input.requestId,
              commandId: input.commandId,
              code: "forbidden",
              retryable: false,
            }),
          ),
        );
        return;
      }
      const { threadId } = input.scope;
      if (threadId === undefined) throw new Error("The fixture's commands run in a thread.");
      const previous = receipts.get(input.commandId);
      const current = read(threadId).state;
      const state: IndexState =
        input.commandName === "start"
          ? { epoch: current.epoch + 1, status: "running", completed: 0, total: 3, symbols: 0 }
          : { ...current, epoch: current.epoch + 1, status: "cancelled" };
      if (previous === undefined) {
        commit(threadId, state);
        receipts.set(input.commandId, state.epoch);
      }
      const respond = () =>
        resume(
          Effect.succeed({
            requestId: input.requestId,
            commandId: commands.length === 2 ? commands[0]!.commandId : input.commandId,
            value: { epoch: previous ?? state.epoch },
            revision: read(threadId).revision,
            replayed: previous !== undefined,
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
  await using screen = await render(<AppRoot router={router} />, {
    container: Object.assign(document.createElement("div"), { id: "root" }),
    router: false,
  });
  const action = page.getByTestId("federated-index");
  const status = page.getByTestId("federated-index-status");
  const editor = page.getByTestId("composer-editor");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await commands2.sendCdp("Input.insertText", { text: "Keep the indexing draft" });
  const contextAction = page.getByTestId("federated-thread-context");
  if (withContext) await expect.element(contextAction).toBeEnabled();
  else await expect.element(contextAction).not.toBeAttached();
  await expect.element(action).toBeEnabled();
  await expect.element(status).toContainText("Fixture index ready");
  const attach = page.getByRole("button", { name: "Attach files", exact: true });
  const checkActions = async () => {
    await expect.element(status).toBeVisible();
    const queries = within(document.body);
    for (const button of [
      queries.getByRole("button", { name: "Attach files" }),
      queries.getByRole("button", { name: "GPT-5.4" }),
      ...(withContext ? [queries.getByTestId("federated-thread-context")] : []),
      queries.getByTestId("federated-index"),
      queries.getByRole("button", { name: "Submit message" }),
    ]) {
      await expect.element(button).toBeEnabled();
      const { left, top, width, height } = button.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      expect(
        hit?.closest("button"),
        button.getAttribute("aria-label") ?? button.textContent ?? "",
      ).toBe(button);
    }
    const fileInput = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const openPicker = rs.fn((event: Event) => event.preventDefault());
    fileInput!.addEventListener("click", openPicker, { once: true });
    await attach.click();
    expect(openPicker).toHaveBeenCalledOnce();
  };
  await checkActions();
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
  await expect.element(editor).toBeFocused();
  await act(finishFirst);
  await expect.element(action).toContainText("Cancel index");
  await act(() =>
    commit(first.id, { epoch: 1, status: "running", completed: 1, total: 3, symbols: 2 }),
  );
  await expect.element(status).toContainText("Index progress 1/3 files");
  expect(
    observations.filter((observer) => observer.input.scope.threadId === first.id),
  ).toHaveLength(1);
  await act(() => original.disconnect());
  expect((await resumed.promise).cursor).toBe(`${first.id}-2`);
  expect((await resynced.promise).cursor).toBeUndefined();
  await expect.element(status).toContainText("Index progress 1/3 files");
  await act(() =>
    commit(first.id, {
      epoch: 1,
      status: "failed",
      failureCode: "integrity",
      completed: 1,
      total: 3,
      symbols: 2,
    }),
  );
  await expect.element(status).toContainText("Index failed. Start again to retry.");
  await expect.element(action).toHaveAccessibleName("Retry index");
  await checkActions();
  await action.click();
  const confirm = async () => {
    await expect.element(action).toHaveAccessibleName("Confirm index action");
    await checkActions();
    await action.click();
  };
  await confirm();
  await expect
    .element(status)
    .toContainText("Confirm the previous index action before starting another.");
  await confirm();
  expect(commands[2]?.commandId).toBe(commands[1]?.commandId);
  expect(commands[3]?.commandId).toBe(commands[1]?.commandId);
  await expect.element(action).toContainText("Cancel index");
  await act(() =>
    commit(first.id, { epoch: 2, status: "completed", completed: 3, total: 3, symbols: 7 }),
  );
  await expect.element(status).toContainText("Indexed 3/3 files · 7 symbols");
  await checkActions();
  await expect.element(editor).toContainText(/Keep the indexing draft/);
  await expect.element(editor).toBeFocused();
  await expect
    .element(page.getByRole("button", { name: "Submit message", exact: true }))
    .toBeEnabled();

  await action.click();
  await expect.element(action).toContainText("Cancel index");
  const observingWork = observations.find(
    (observer) => observer.active && observer.input.scope.threadId === first.id,
  )!;
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await observingWork.closed;
  await asLocator(editor).click();
  await expect.element(status).toContainText("Fixture index ready");
  expect(commands.map((command) => command.commandName)).toEqual([
    "start",
    "start",
    "start",
    "start",
    "start",
  ]);
  await act(() => {
    observingWork.emit(frame(observingWork.input, "update"));
  });
  await expect.element(status).toContainText("Fixture index ready");
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${first.id}` }));
  await asLocator(editor).click();
  await expect.element(action).toContainText("Cancel index");
  await expect.element(editor).toContainText(/Keep the indexing draft/);
  await action.click();
  await expect.element(status).toContainText("Stopped after 0/3 files");
  expect(commands.map((command) => command.commandName)).toEqual([
    "start",
    "start",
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
  expect(commands).toHaveLength(6);
}

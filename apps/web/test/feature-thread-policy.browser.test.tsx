import { createMemoryHistory } from "@tanstack/react-router";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadPolicyOperationError,
  ThreadPolicyRefusal,
  WS_METHODS,
  type AuthSessionState,
  type PluginOperationInput,
  type ThreadPolicyBinding,
  type ThreadPolicyReadInput,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
  type ThreadPolicyRecoveryResult,
  type ThreadPolicyState,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  useFeatureClient,
  type FeatureClient,
  type FeatureScope,
} from "@t3tools/plugin-api/feature-client";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { threadPolicyRelease } from "@t3tools/plugin-thread-context/thread-policy-metadata";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import {
  HostFeatureClientProvider,
  useHostFeatureReadOperations,
} from "~/federation/featureClient";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import { environmentSession } from "~/state/session";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  PROJECT_ID,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render, stubGlobal } from "./render";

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
  const runtime = createTestFederationHost();
  runtime.registerRemotes([
    {
      name: "thread_policy_browser_test",
      entry: new URL(release.artifacts.web.entry, window.location.href).href,
    },
  ]);
  const remote = await runtime.loadRemote<FixtureModule>(
    "thread_policy_browser_test/thread-policy",
  );
  expect(remote?.runtimeIdentity.useState).toBe(useState);
  expect(remote?.runtimeIdentity.useComposerController).toBe(useComposerController);
  expect(remote?.runtimeIdentity.ComposerParts).toBe(ComposerParts);
  expect(remote?.runtimeIdentity.useFeatureClient).toBe(useFeatureClient);
  return remote;
}

it("revokes retained host clients when their owner, live configuration or read permission changes", async () => {
  const identity = { pluginId: "review/read", releaseId: "v1", hostApiVersion: "1" } as const;
  const operation = defineFeatureOperation({
    localId: "read",
    version: "1",
    scope: "thread",
    access: "read",
    input: Schema.Struct({}),
    output: Schema.String,
    error: Schema.Never,
  });
  const first = threadWithHistory("feature-owner-first", 1);
  const second = threadWithHistory("feature-owner-second", 1);
  const install = (available: boolean) =>
    installFakeEnvironment([first, second], {
      featurePlugins: [
        { ...identity, available, generation: "retained-binding", operations: [operation] },
      ],
    });
  let environment = install(true);
  using _environment = { [Symbol.dispose]: () => environment[Symbol.dispose]() };
  const replaceConfiguration = (available: boolean) => {
    environment[Symbol.dispose]();
    environment = install(available);
  };
  const scope = (threadId: string): FeatureScope => ({
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    threadId,
  });
  const firstScope = scope(first.id);
  const secondScope = scope(second.id);
  const captured: FeatureClient[] = [];
  const requests: PluginOperationInput[] = [];
  let admitted = Promise.withResolvers<void>();
  using _queries = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) =>
    Effect.sync(() => {
      requests.push(input);
      admitted.resolve();
    }).pipe(Effect.andThen(Effect.never)),
  );
  function Probe({ scope }: { readonly scope: FeatureScope }) {
    const client = useFeatureClient();
    const operations = useHostFeatureReadOperations(scope);
    return (
      <>
        <button
          type="button"
          disabled={!client.availability(identity, operation, scope).available}
          onClick={() => captured.push(client)}
        >
          Capture feature client
        </button>
        <output aria-label="Read operations">{operations.length}</output>
      </>
    );
  }
  const tree = (owner: FeatureScope) => (
    <AppAtomRegistryProvider>
      <HostFeatureClientProvider scope={owner} readOnly>
        <Probe scope={owner} />
      </HostFeatureClientProvider>
    </AppAtomRegistryProvider>
  );
  await using screen = await render(tree(firstScope), { router: false });
  const capture = screen.getByRole("button", { name: "Capture feature client" });
  await expect.element(capture).toBeEnabled();
  await expect
    .element(screen.getByRole("status", { name: "Read operations" }))
    .toHaveTextContent("1");
  await capture.click();
  const firstClient = captured[0]!;
  await screen.rerender(tree(firstScope));
  await capture.click();
  expect(captured.at(-1)).toBe(firstClient);
  const firstRead = firstClient.invoke(identity, operation, {}, { scope: firstScope });
  await admitted.promise;
  await screen.rerender(tree(secondScope));
  await expect(firstRead).resolves.toMatchObject({ ok: false, code: "cancelled" });
  expect(firstClient.availability(identity, operation, firstScope).available).toBe(false);
  await expect(
    firstClient.invoke(identity, operation, {}, { scope: firstScope }),
  ).resolves.toMatchObject({
    ok: false,
    code: "cancelled",
  });

  await capture.click();
  const secondClient = captured.at(-1)!;
  admitted = Promise.withResolvers<void>();
  const secondRead = secondClient.invoke(identity, operation, {}, { scope: secondScope });
  await admitted.promise;
  await act(() => replaceConfiguration(false));
  await expect.element(capture).toBeDisabled();
  await expect
    .element(screen.getByRole("status", { name: "Read operations" }))
    .toHaveTextContent("0");
  await expect(secondRead).resolves.toMatchObject({ ok: false, code: "cancelled" });
  await act(() => replaceConfiguration(true));
  await expect.element(capture).toBeEnabled();
  expect(secondClient.availability(identity, operation, secondScope).available).toBe(false);

  let canRead = true;
  const previousFetch = globalThis.fetch;
  using _permission = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const result = await previousFetch(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (canRead || url.pathname !== "/api/auth/session") return result;
    const session = (await result.json()) as AuthSessionState;
    return new Response(JSON.stringify({ ...session, scopes: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  await capture.click();
  const thirdClient = captured.at(-1)!;
  expect(thirdClient.threadPolicy.availability(secondScope, "rebind")).toEqual({
    available: false,
    code: "forbidden",
  });
  admitted = Promise.withResolvers<void>();
  const thirdRead = thirdClient.invoke(identity, operation, {}, { scope: secondScope });
  await admitted.promise;
  await act(() => {
    canRead = false;
    appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
  });
  await expect.element(capture).toBeDisabled();
  await expect(thirdRead).resolves.toMatchObject({ ok: false, code: "cancelled" });
  await act(() => {
    canRead = true;
    appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
  });
  await expect.element(capture).toBeEnabled();
  await expect(
    thirdClient.invoke(identity, operation, {}, { scope: secondScope }),
  ).resolves.toMatchObject({
    ok: false,
    code: "cancelled",
  });
  expect(requests.map((request) => request.scope.threadId)).toEqual([
    first.id,
    second.id,
    second.id,
  ]);
});

it("uses the scoped host policy port and recovers the original change before permitting a retry", async () => {
  await page.viewport(1280, 900);
  const release = threadPolicyRelease(
    "file:///unused-node-fixture/mf-manifest.json",
    "/federation/thread-policy-fixture/mf-manifest.json",
  );
  const installed = await initializeFederatedFeaturePlugins(
    undefined,
    { format: 1, plugins: [{ enabled: true, release }] },
    loadFixture,
  );
  using _plugins = { [Symbol.dispose]: () => installed.dispose() };
  expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
  const first = threadWithHistory("thread-policy-first", 1);
  const second = threadWithHistory("thread-policy-second", 1);
  using _environment = installFakeEnvironment([first, second]);
  let binding: ThreadPolicyBinding = {
    kind: { pluginId: release.pluginId, localId: "review", contractVersion: "1" },
    configVersion: 1,
    config: { label: "Retained review" },
    revision: 2,
  };
  let available = false;
  let nextResponse: "lost-after-commit" | "lost-before-commit" | "busy" | "forbidden" | "success" =
    "lost-after-commit";
  const reads: ThreadPolicyReadInput[] = [];
  const mutations: ThreadPolicyRebindRequest[] = [];
  const recoveries: ThreadPolicyRebindRequest[] = [];
  const receipts = new Map<string, ThreadPolicyRebindResult>();
  const selectedAt = "2026-01-01T00:00:00.000Z";
  const history = [
    { binding, selectedAt },
    { binding: BUILTIN_CHAT_POLICY_BINDING, selectedAt },
  ];
  using _reads = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy,
    (input: ThreadPolicyReadInput) => {
      reads.push(input);
      return Effect.succeed({
        binding,
        availability: available ? { available: true } : { available: false, reason: "unavailable" },
        history: { entries: [...history], nextBeforeRevision: null },
      } satisfies ThreadPolicyState);
    },
  );
  using _changes = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy,
    (input: ThreadPolicyRebindRequest) => {
      mutations.push(structuredClone(input));
      const response = nextResponse;
      nextResponse = "success";
      if (response === "lost-before-commit")
        return Effect.fail(new ThreadPolicyOperationError({ code: "unavailable" }));
      if (response === "forbidden")
        return Effect.fail(new ThreadPolicyOperationError({ code: "forbidden" }));
      if (response === "busy")
        return Effect.fail(
          new ThreadPolicyOperationError({
            code: "refused",
            refusal: new ThreadPolicyRefusal({ threadId: input.scope.threadId, reason: "busy" }),
          }),
        );
      expect(input.expectedBindingRevision).toBe(binding.revision);
      binding = { ...input.selection, revision: binding.revision + 1 };
      available = true;
      history.unshift({ binding, selectedAt });
      const result = {
        status: "committed",
        commandId: input.commandId,
        binding,
        sequence: receipts.size + 1,
        replayed: false,
      } as const satisfies ThreadPolicyRebindResult;
      receipts.set(input.commandId, result);
      return response === "lost-after-commit"
        ? Effect.fail(new ThreadPolicyOperationError({ code: "unavailable" }))
        : Effect.succeed(result);
    },
  );
  using _recoveries = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicy,
    (input: ThreadPolicyRebindRequest) => {
      recoveries.push(structuredClone(input));
      const result = receipts.get(input.commandId);
      return Effect.succeed(
        (result === undefined
          ? { status: "missing", commandId: input.commandId }
          : {
              status: "committed",
              commandId: result.commandId,
              binding: result.binding,
              sequence: result.sequence,
            }) satisfies ThreadPolicyRecoveryResult,
      );
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  // This test supplies the real app router so navigation also disposes the mounted feature scope.
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });
  const read = page.getByTestId("thread-policy-read");
  const review = page.getByTestId("thread-policy-review");
  const chat = page.getByTestId("thread-policy-chat");
  const recover = page.getByTestId("thread-policy-recover");
  const status = page.getByTestId("thread-policy-status");
  const controls = page.getByTestId("federated-thread-policy-controls");
  const editor = page.getByTestId("composer-editor");
  await expect.element(read).toBeEnabled();
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Keep the policy review draft" });
  await expect.element(controls).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: "__screenshots__/thread-policy-before.png", fullPage: false });
  await read.click();
  await expect
    .element(status)
    .toHaveTextContent("Policy code is unavailable. Its saved selection and history are retained.");
  await expect
    .element(page.getByTestId("thread-policy-current"))
    .toMatchTextContent(/revision 2\./);
  expect(reads[0]?.scope).toMatchObject({ environmentId: ENVIRONMENT_ID, threadId: first.id });
  await chat.click();
  await expect
    .element(status)
    .toHaveTextContent(
      "The policy may have changed. Recover its receipt before making another change.",
    );
  await expect.element(review).toBeDisabled();
  await expect.element(chat).toBeDisabled();
  expect(mutations).toHaveLength(1);
  await expect.element(controls).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: "__screenshots__/thread-policy-uncertain.png", fullPage: false });

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
  await expect.element(read).toBeEnabled();
  await expect.element(recover).not.toBeInTheDocument();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${first.id}` }));
  await expect.element(recover).toBeEnabled();
  await recover.click();
  await expect
    .element(status)
    .toMatchTextContent(/^Recovered the saved policy change at revision 3\./);
  expect(recoveries).toEqual([mutations[0]]);
  expect(mutations).toHaveLength(1);
  await expect.element(editor).toMatchTextContent(/Keep the policy review draft/);

  await read.click();
  await expect.element(review).toBeEnabled();
  nextResponse = "lost-before-commit";
  await review.click();
  await expect.element(recover).toHaveTextContent("Recover policy change");
  await recover.click();
  await expect
    .element(status)
    .toHaveTextContent("No recorded policy change was found. Retry the original change.");
  expect(mutations).toHaveLength(2);
  expect(recoveries[1]).toEqual(mutations[1]);
  await expect.element(recover).toHaveTextContent("Retry original policy change");
  nextResponse = "forbidden";
  await recover.click();
  await expect
    .element(status)
    .toHaveTextContent(
      "The policy may have changed. Recover its receipt before making another change.",
    );
  await expect.element(recover).toHaveTextContent("Recover policy change");
  await recover.click();
  await expect.element(recover).toHaveTextContent("Retry original policy change");
  await recover.click();
  await expect.element(status).toMatchTextContent(/^Policy change saved at revision 4\./);
  expect(mutations).toHaveLength(4);
  expect(mutations[2]).toEqual(mutations[1]);
  expect(mutations[3]).toEqual(mutations[1]);

  await read.click();
  await expect.element(chat).toBeEnabled();
  nextResponse = "busy";
  await chat.click();
  await expect
    .element(status)
    .toHaveTextContent("Finish or cancel unfinished work before changing this policy.");
  await expect.element(recover).not.toBeInTheDocument();
  await expect.element(editor).toMatchTextContent(/Keep the policy review draft/);
  await expect
    .element(screen.container.querySelector<HTMLDivElement>('[data-chat-composer-footer="true"]'))
    .toBeVisible();
  await expect.element(controls).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: "__screenshots__/thread-policy-after.png", fullPage: false });
});

const unavailablePolicy: ThreadPolicyState = {
  binding: {
    kind: { pluginId: "example/review", localId: "review", contractVersion: "1" },
    configVersion: 1,
    config: { label: "Review" },
    revision: 1,
  },
  availability: { available: false, reason: "unavailable" },
  history: { entries: [], nextBeforeRevision: null },
};

it.each([false, true])(
  "clears the reset notice after confirmation (replayed: %s)",
  async (replayed) => {
    const thread = threadWithHistory(`policy-recovery-${replayed}`, 1);
    using _environment = installFakeEnvironment([thread]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const rebinds: ThreadPolicyRebindRequest[] = [];
    const reply = Promise.withResolvers<void>();
    const binding = { ...BUILTIN_CHAT_POLICY_BINDING, revision: 2 };
    const availablePolicy: ThreadPolicyState = {
      ...unavailablePolicy,
      binding,
      availability: { available: true },
    };
    const savedRequest: ThreadPolicyRebindRequest = {
      scope: { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: thread.id },
      commandId: CommandId.make("command:policy-reset-before-reload"),
      expectedBindingRevision: 1,
      selection: {
        kind: BUILTIN_CHAT_POLICY_BINDING.kind,
        configVersion: BUILTIN_CHAT_POLICY_BINDING.configVersion,
        config: BUILTIN_CHAT_POLICY_BINDING.config,
      },
    };
    const storageKey = "t3code:thread-policy-recovery";
    using _storage = {
      [Symbol.dispose]: () => localStorage.removeItem(storageKey),
    };
    if (replayed) {
      localStorage.setItem(storageKey, JSON.stringify({ entries: [savedRequest] }));
    }
    let policy = replayed ? availablePolicy : unavailablePolicy;
    using _policy = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadPolicy, () =>
      Effect.succeed(policy),
    );
    using _rebind = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy,
      (request: ThreadPolicyRebindRequest) =>
        Effect.gen(function* () {
          rebinds.push(request);
          yield* Effect.promise(() => reply.promise);
          policy = availablePolicy;
          const result: ThreadPolicyRebindResult = {
            status: "committed",
            commandId: request.commandId,
            binding,
            sequence: 1,
            replayed,
          };
          return result;
        }),
    );
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot owns the real router.
      router: false,
    });

    const retry = page.getByRole("button", { name: "Retry policy reset" });
    if (replayed) {
      await expect.element(retry).toBeVisible();
      await retry.click();
    } else {
      await expect.element(page.getByText("This thread's policy is unavailable")).toBeVisible();
      await page.getByRole("button", { name: "Reset to chat policy" }).click();
    }
    await expect.element(retry).toBeDisabled();

    reply.resolve();
    await expect
      .element(page.getByText("This thread's policy is unavailable"))
      .not.toBeInTheDocument();
    await expect.element(retry).not.toBeInTheDocument();
    expect(rebinds).toHaveLength(1);
    if (replayed) expect(rebinds).toEqual([savedRequest]);
    expect(rebinds[0]).toMatchObject({
      scope: { environmentId: ENVIRONMENT_ID, threadId: thread.id },
      expectedBindingRevision: 1,
      selection: {
        kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
        configVersion: 1,
        config: {},
      },
    });
  },
);

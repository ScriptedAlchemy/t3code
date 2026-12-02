import { createMemoryHistory } from "@tanstack/react-router";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
  type ThreadPolicyState,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// Transform the real composer before the test's timeout starts.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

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

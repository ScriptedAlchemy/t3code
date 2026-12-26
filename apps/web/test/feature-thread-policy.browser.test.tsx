import { createMemoryHistory } from "@tanstack/react-router";
import { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  ThreadPolicyOperationError,
  ThreadPolicyRefusal,
  type ThreadPolicyBinding,
  type ThreadPolicyReadInput,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
  type ThreadPolicyRecoveryResult,
  type ThreadPolicyState,
} from "@t3tools/contracts/threadPolicy";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  threadPolicyControlsRelease,
  reviewSelection,
} from "@t3tools/plugin-thread-context/thread-policy-controls";
import * as Effect from "effect/Effect";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { browserThreadPolicyRecoveryStore } from "~/connection/threadPolicyRecoveryStore";
import { runtime } from "~/lib/runtime";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  PROJECT_ID,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";
import { asLocator, pressKeys } from "./browserActions";
import { within } from "@testing-library/dom";
import { commands } from "@rstest/browser";

function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "composer-ui-image", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/composer-ui-image", expiresAt: 0 }),
  );
  const status = rs.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = rs.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]() {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

it.each([1280, 414, 320])(
  "recovers an emitted policy change without resending or losing the draft at %ipx",
  async (width) => {
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    createTestFederationHost();
    const release = threadPolicyControlsRelease("file:///unused-node-fixture/mf-manifest.json");
    const installed = await initializeFederatedFeaturePlugins(undefined, {
      format: 1,
      plugins: [{ enabled: true, release }],
    });
    using _plugins = { [Symbol.dispose]: () => installed.dispose() };
    expect(installed.registry.getSnapshot().diagnostics).toEqual([]);
    const first = threadWithHistory("policy-first-" + width, 1);
    const second = threadWithHistory("policy-second-" + width, 1);
    using _environment = installFakeEnvironment([first, second], { acceptCommands: true });
    let binding: ThreadPolicyBinding = { ...reviewSelection, revision: 2 };
    let available = false;
    let nextResponse:
      | "lost-after-commit"
      | "lost-before-commit"
      | "busy"
      | "forbidden"
      | "success" = "lost-after-commit";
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
          availability: available
            ? { available: true }
            : { available: false, reason: "unavailable" },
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
    await using screen = await render(<AppRoot router={router} />, {
      container: Object.assign(document.createElement("div"), { id: "root" }),
      // AppRoot owns the real router.
      router: false,
    });

    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const read = button("Read policy");
    const recover = button("Check receipt");
    const retry = button("Retry change");
    const editor = page.getByTestId("composer-editor");
    const controls = page.getByTestId("thread-policy-controls");
    const status = page.getByTestId("thread-policy-status");
    const submit = button("Submit message");
    const showComposer = async () => {
      if (width < 640 && !within(document.body).queryByRole("button", { name: "Read policy" }))
        await button("Expand composer").click();
      await expect.element(read).toBeEnabled();
    };
    await showComposer();
    await editor.click();
    const text = "Keep the policy draft";
    await commands.sendCdp("Input.insertText", { text });
    await expect.element(editor).toContainText(text);
    await expect.element(controls).toBeInViewport({ ratio: 1 });
    await commands.screenshot({ path: `__screenshots__/thread-policy-before-${width}.png` });
    await read.click();
    await expect.element(status).toContainText(/Policy unavailable/);
    await expect
      .element(page.getByTestId("thread-policy-current"))
      .toContainText(/review · revision 2. History: 2, 1/);
    expect(reads).toEqual([
      {
        scope: { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: first.id },
        limit: 5,
      },
    ]);
    await button("Use chat").click();
    await expect.element(status).toContainText(/Change unconfirmed/);
    await expect.element(controls).toBeInViewport({ ratio: 1 });
    expect(mutations).toHaveLength(1);
    await commands.screenshot({ path: `__screenshots__/thread-policy-uncertain-${width}.png` });

    await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${second.id}` }));
    await showComposer();
    await expect.element(recover).not.toBeAttached();
    await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${first.id}` }));
    await showComposer();
    await expect.element(editor).toContainText(text);
    await recover.click();
    await expect.element(status).toContainText("Recovered revision 3.");
    expect(recoveries).toEqual([mutations[0]]);
    expect(mutations).toHaveLength(1);

    using _uploads = acceptAttachmentUploads();
    const picker = screen.container.querySelector<HTMLInputElement>('input[type="file"][multiple]');
    if (!picker) throw new Error("Missing composer file input");
    using open = rs.spyOn(picker, "click").mockImplementation(() => {});
    const attach = button("Attach files");
    await attach.click();
    expect(open).toHaveBeenCalledOnce();
    const bytes = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      ),
      (char) => char.charCodeAt(0),
    );
    await asLocator(picker).setInputFiles(new File([bytes], "policy.png", { type: "image/png" }));
    const attachment = page.getByRole("img", { name: "policy.png" });
    await expect.element(attachment).toBeVisible();
    await read.click();
    nextResponse = "lost-before-commit";
    await button("Use review").click();
    await expect.element(retry).not.toBeAttached();
    await recover.click();
    await expect.element(status).toContainText(/No receipt yet/);
    expect(mutations).toHaveLength(2);
    expect(recoveries[1]).toEqual(mutations[1]);
    nextResponse = "forbidden";
    await retry.click();
    await expect.element(status).toContainText(/Change unconfirmed/);
    await expect.element(retry).not.toBeAttached();
    await recover.click();
    await retry.click();
    await expect.element(status).toContainText("Saved revision 4.");
    expect(mutations.slice(2)).toEqual([mutations[1], mutations[1]]);
    expect(recoveries[2]).toEqual(mutations[1]);
    expect(mutations[1]).toMatchObject({ selection: reviewSelection, expectedBindingRevision: 3 });

    await read.click();
    nextResponse = "busy";
    await button("Use chat").click();
    await expect.element(status).toContainText(/Finish or cancel/);
    await expect.element(recover).not.toBeAttached();
    await expect.element(controls).toBeInViewport({ ratio: 1 });
    await expect.element(editor).toContainText(/Keep the policy draft/);
    await expect.element(attachment).toBeVisible();
    await expect.element(submit).toBeEnabled();
    const model = button("GPT-5.4");
    const queries = within(document.body);
    for (const name of ["Attach files", "GPT-5.4", "Read policy", "Submit message"]) {
      const node = queries.getByRole("button", { name });
      const rect = node.getBoundingClientRect();
      expect(
        document
          .elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          ?.closest("button"),
      ).toBe(node);
    }
    await commands.screenshot({ path: `__screenshots__/thread-policy-after-${width}.png` });
    await model.click();
    await expect.element(model).toHaveAttribute("aria-expanded", "true");
    await pressKeys("{Escape}");
    await showComposer();
    const messages = () =>
      dispatchedCommands().filter((command) => command.type === "message.dispatch");
    expect(messages()).toHaveLength(0);
    await submit.click();
    await rs.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]).toMatchObject({
      text: expect.stringContaining(text),
      attachments: [expect.objectContaining({ name: "policy.png" })],
    });
  },
);

it("restores a pending host reset from browser storage and only resends on explicit retry", async () => {
  const thread = threadWithHistory("policy-reload", 1);
  using _environment = installFakeEnvironment([thread]);
  const { kind, configVersion, config } = BUILTIN_CHAT_POLICY_BINDING;
  const request: ThreadPolicyRebindRequest = {
    scope: { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: thread.id },
    commandId: CommandId.make("persisted"),
    expectedBindingRevision: 2,
    selection: { kind, configVersion, config },
  };
  const other = {
    ...request,
    scope: { ...request.scope, environmentId: EnvironmentId.make("removed") },
  };
  const key = "t3code:thread-policy-recovery";
  using _storage = { [Symbol.dispose]: () => localStorage.removeItem(key) };
  localStorage.setItem(key, JSON.stringify({ entries: [other, request] }));
  await runtime.runPromise(
    browserThreadPolicyRecoveryStore.clearEnvironment(other.scope.environmentId),
  );
  const lookedUp: ThreadPolicyRebindRequest[] = [];
  const sent: ThreadPolicyRebindRequest[] = [];
  using _recover = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicy,
    (input: ThreadPolicyRebindRequest) => {
      lookedUp.push(input);
      return Effect.succeed({ status: "missing", commandId: input.commandId });
    },
  );
  using _rebind = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy,
    (input: ThreadPolicyRebindRequest) => {
      sent.push(input);
      return Effect.succeed({
        status: "committed",
        commandId: input.commandId,
        binding: { ...input.selection, revision: 3 },
        sequence: 4,
        replayed: true,
      } satisfies ThreadPolicyRebindResult);
    },
  );

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot owns the real router.
    router: false,
  });
  const retry = screen.getByRole("button", { name: "Retry policy reset" });
  await expect.element(retry).toBeEnabled();
  await rs.waitFor(() => expect(lookedUp).toEqual([request]));
  expect(sent).toEqual([]);
  await retry.click();
  await expect.element(retry).not.toBeAttached();
  expect(sent).toEqual([request]);
  expect(localStorage.getItem(key)).toBe(JSON.stringify({ entries: [] }));
});

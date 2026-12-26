import * as NodeAssert from "node:assert/strict";

import {
  CommandId,
  ThreadId,
  type ProjectId,
  type RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { BUILTIN_CHAT_POLICY_BINDING } from "@t3tools/contracts/threadPolicy";
import {
  requestNavigationIdentity,
  requestPage,
  requestPageButton,
  requestPanel,
  requestPanelButton,
} from "@t3tools/plugin-thread-context/request-navigation-metadata";
import * as Effect from "effect/Effect";
import type { Locator, Page } from "playwright-core";

import type { PolicyRecoveryClient } from "./policyRecoveryClient.ts";

const approvalPrompt = "Ask before running this [fixture:approve]";
const heldPrompt = "Delegate this [fixture:hold]";

interface Request {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

/**
 * Opens pending approvals from an installed plugin with Enter, and answers them with
 * the host's own buttons. The server's records decide whether anything was answered.
 */
export async function checkRequestNavigation(input: {
  readonly surface: "electron" | "web";
  readonly page: Page;
  /** What every app route starts with on this surface. */
  readonly base: string;
  readonly client: PolicyRecoveryClient;
  readonly projectId: ProjectId;
  readonly otherProjectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly enter: (step: string) => void;
  readonly waitForThread: <A>(
    threadId: ThreadId,
    select: (projection: OrchestrationV2ThreadProjection) => A | undefined,
  ) => Promise<A>;
  readonly capture: (name: string) => Promise<unknown>;
}) {
  const { surface, page, base, client, projectId, otherProjectId, waitForThread } = input;
  const { environmentId } = client;
  const enter = (step: string) => input.enter(`${surface}: ${step}`);
  const chat = (threadId: ThreadId) =>
    page.locator(`[data-chat-thread-key="${environmentId}:${threadId}"]`);
  const focusedRequest = ({ threadId, requestId }: Request) =>
    chat(threadId).locator(`[data-runtime-request-id="${requestId}"]:focus`);
  const enabled = (name: string) => page.locator("button:enabled").filter({ hasText: name });
  const focused = (name: string) => page.locator("button:focus").filter({ hasText: name });

  const settings = {
    createdBy: "user",
    creationSource: "web",
    modelSelection: { instanceId: input.providerInstanceId, model: "saved-model" },
    runtimeMode: "approval-required",
    interactionMode: "default",
  } as const;
  const send = async (name: string, owner: ProjectId, text: string) => {
    const threadId = ThreadId.make(`request-navigation-${surface}-${name}`);
    await Effect.runPromise(
      client.rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: owner,
        ...settings,
        title: `Request ${surface} ${name}`,
        titleRenamed: true,
        branch: null,
        worktreePath: null,
        policySelection: BUILTIN_CHAT_POLICY_BINDING,
      }),
    );
    await page.goto(`${base}/${environmentId}/${threadId}`);
    await chat(threadId).getByTestId("composer-editor").fill(text);
    await chat(threadId).getByRole("button", { name: "Submit message", exact: true }).click();
    return threadId;
  };
  const pendingIn = async (threadId: ThreadId): Promise<Request> => ({
    threadId,
    requestId: await waitForThread(
      threadId,
      (projection) => projection.runtimeRequests.find(({ status }) => status === "pending")?.id,
    ),
  });
  const ask = async (name: string, owner: ProjectId) =>
    pendingIn(await send(name, owner, approvalPrompt));
  /** Gives the thread's held turn a child, and returns the child's thread. */
  const delegate = async (parentThreadId: ThreadId, task: string) => {
    const parent = await waitForThread(parentThreadId, ({ runs }) => {
      const run = runs.find(({ status }) => status === "running");
      return run?.rootNodeId ? { runId: run.id, nodeId: run.rootNodeId } : undefined;
    });
    await Effect.runPromise(
      client.rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "delegated_task.request",
        commandId: CommandId.make(`${parentThreadId}:delegate`),
        parentThreadId,
        parentRunId: parent.runId,
        parentNodeId: parent.nodeId,
        task,
        ...settings,
      }),
    );
    return waitForThread(
      parentThreadId,
      ({ subagents }) => subagents[0]?.childThreadId ?? undefined,
    );
  };
  const openPage = async ({ threadId, requestId }: Request, owner?: ProjectId) => {
    const resultKey = Buffer.from(
      JSON.stringify({
        kind: "runtime-request",
        environmentId,
        threadId,
        requestId,
        ...(owner && { projectId: owner }),
      }),
    ).toString("base64url");
    const search = new URLSearchParams({ environmentId, projectId, resultKey });
    await page.goto(
      `${base}/extensions/${requestNavigationIdentity.pluginId}/${requestPage.localId}?${search}`,
    );
    // The page can stay mounted between selections, so wait for this one.
    await page.locator(`button[value="${requestId}"]:enabled`).waitFor();
    // The router may rewrite the address it was given.
    return page.url();
  };
  const press = async (button: Locator) => {
    await button.focus();
    await page.keyboard.press("Enter");
  };
  const requirePending = async ({ threadId, requestId }: Request) => {
    const { runtimeRequests } = await client.projection(threadId);
    NodeAssert.deepEqual(
      runtimeRequests.map(({ id, status }) => ({ id, status })),
      [{ id: requestId, status: "pending" }],
      "Opening a request does not answer it.",
    );
  };
  /** Tabs from the focused request to one of its own buttons and presses it. */
  const answer = async (
    request: Request,
    name: "Approve" | "Decline",
    decision: ProviderApprovalDecision,
  ) => {
    await focusedRequest(request).waitFor();
    const reached = () =>
      page.evaluate(
        ([id, label]) => {
          const active = document.activeElement;
          return (
            active
              ?.closest("[data-runtime-request-id]")
              ?.getAttribute("data-runtime-request-id") === id &&
            active?.textContent?.trim() === label
          );
        },
        [request.requestId, name] as const,
      );
    for (let stops = 0; stops < 6 && !(await reached()); stops++) await page.keyboard.press("Tab");
    NodeAssert.ok(await reached(), `Tab reaches ${name} inside the opened request.`);
    await page.keyboard.press("Enter");
    // The fixture holds its turn until the answer arrives, so completion proves delivery.
    const settled = await waitForThread(request.threadId, (projection) =>
      projection.runs.every(({ status }) => status === "completed")
        ? projection.runtimeRequests
        : undefined,
    );
    NodeAssert.deepEqual(
      settled.map((entry) => [entry.id, entry.status, entry.decision]),
      [[request.requestId, "resolved", decision]],
      "The chosen answer is recorded once.",
    );
    await chat(request.threadId).locator('[data-workspace-area="composer"]:focus-within').waitFor();
  };

  /** Opens the request from the page, goes Back, and opens it again from the restored focus. */
  const openAndReturn = async (request: Request) => {
    const origin = await openPage(request);
    await press(enabled(requestPageButton));
    await focusedRequest(request).waitFor();
    NodeAssert.ok(
      decodeURIComponent(page.url()).endsWith(`/${environmentId}/${request.threadId}`),
      "The owner's thread opens.",
    );
    await requirePending(request);
    await page.evaluate(() => window.history.back());
    await focused(requestPageButton).waitFor();
    NodeAssert.equal(page.url(), origin, "Back returns to the same page and selection.");
    await requirePending(request);
    await page.keyboard.press("Enter");
    await focusedRequest(request).waitFor();
    await requirePending(request);
  };
  /**
   * Holds the page's second membership read for a request's thread. The host makes it after it has
   * seen the request pending and before it opens the thread. `answered` turns true once the same
   * socket has delivered the request's answer, so the held read's reply can only come after it.
   */
  const holdOpening = ({ threadId, requestId }: Request) =>
    page.evaluateHandle(
      ([method, thread, request]) => {
        const { send } = WebSocket.prototype;
        const held: Array<() => void> = [];
        const opening = {
          held,
          answered: false,
          release: () => {
            WebSocket.prototype.send = send;
            for (const resume of held) resume();
          },
        };
        let reads = 0;
        WebSocket.prototype.send = function (this: WebSocket, data) {
          const matches =
            typeof data === "string" && data.includes(method) && data.includes(thread);
          if (!matches || ++reads === 1) return send.call(this, data);
          held.push(() => send.call(this, data));
          this.addEventListener("message", ({ data: frame }) => {
            opening.answered ||=
              typeof frame === "string" &&
              ['"runtime-request.updated"', '"status":"resolved"', request].every((part) =>
                frame.includes(part),
              );
          });
        };
        return opening;
      },
      [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, threadId, requestId] as const,
    );

  enter("asking for approval in two projects");
  const own = await ask("own", projectId);
  const other = await ask("other", otherProjectId);
  const resolving = await ask("resolving", otherProjectId);
  enter("asking for approval in a child's child");
  const root = await send("root", projectId, heldPrompt);
  const nested = await pendingIn(await delegate(await delegate(root, heldPrompt), approvalPrompt));

  enter("opening a nested child's request from the project page and returning");
  await openAndReturn(nested);
  await input.capture(`request-${surface}-nested`);
  enter("approving the nested child's request");
  await answer(nested, "Approve", "accept");

  const resolveWhileOpening = async (request: Request, owner?: ProjectId) => {
    const origin = await openPage(request, owner);
    const result = page.locator(`button[value="${request.requestId}"] + output`);
    const opening = await holdOpening(request);
    const started = performance.now();
    try {
      await press(enabled(requestPageButton));
      await page.waitForFunction(({ held }) => held.length > 0, opening);
      await Effect.runPromise(
        client.rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          type: "runtime-request.respond",
          commandId: CommandId.make(`${request.threadId}:respond`),
          ...request,
          decision: "accept",
        }),
      );
      await page.waitForFunction(({ answered }) => answered, opening);
      NodeAssert.equal(await result.textContent(), "", "Opening still waits for membership.");
    } finally {
      await opening.evaluate(({ release }) => release());
    }
    await result
      .filter({ hasText: JSON.stringify({ status: "refused", reason: "unavailable" }) })
      .waitFor();
    // The host also returns unavailable when its five-second lookup expires.
    NodeAssert.ok(performance.now() - started < 5000, "Refusal precedes the lookup timeout.");
    await chat(request.threadId).waitFor({ state: "detached" });
    await focused(requestPageButton).waitFor();
    NodeAssert.equal(page.url(), origin, "The page keeps its selection.");
    await requirePending(own);
    await requirePending(other);
  };

  enter("resolving a nested child's request while the page is opening it");
  const resolvingRoot = await send("resolving-root", projectId, heldPrompt);
  const child = await delegate(resolvingRoot, heldPrompt);
  await resolveWhileOpening(await pendingIn(await delegate(child, approvalPrompt)));

  enter("resolving another project's request while the page is opening it");
  await resolveWhileOpening(resolving, otherProjectId);
  await input.capture(`request-${surface}-resolved-while-opening`);

  enter("opening a request from the project page and returning");
  await openAndReturn(own);
  await input.capture(`request-${surface}-opened`);

  enter("opening the request from the thread panel");
  await page.keyboard.press("ControlOrMeta+K");
  await page.keyboard.insertText(requestPanel.title);
  await page.getByRole("option", { name: requestPanel.title }).click();
  await press(enabled(requestPanelButton));
  await focusedRequest(own).waitFor();
  await requirePending(own);
  enter("approving with the host's button");
  await answer(own, "Approve", "accept");
  await input.capture(`request-${surface}-approved`);

  enter("opening another project's request over the page");
  const overview = await openPage(other, otherProjectId);
  const dialog = page.getByRole("dialog").filter({ has: chat(other.threadId) });
  const expectReturnToPage = async () => {
    await dialog.waitFor({ state: "detached" });
    await focused(requestPageButton).waitFor();
    NodeAssert.equal(page.url(), overview, "The page stays open under the request.");
  };
  await press(enabled(requestPageButton));
  await dialog.waitFor();
  await focusedRequest(other).waitFor();
  await requirePending(other);
  await input.capture(`request-${surface}-other-project`);
  enter("dismissing the unanswered request with Escape without stopping its turn");
  await page.keyboard.press("Escape");
  await expectReturnToPage();
  await requirePending(other);
  enter("declining with the host's button");
  await page.keyboard.press("Enter");
  await answer(other, "Decline", "decline");
  await press(dialog.getByRole("button", { name: "Close", exact: true }).last());
  await expectReturnToPage();
}

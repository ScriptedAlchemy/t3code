import * as NodeAssert from "node:assert/strict";

import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type RuntimeRequestId,
} from "@t3tools/contracts";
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

const prompt = "Ask before running this [fixture:approve]";

interface Request {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

/**
 * Opens pending approvals from an installed plugin with the keyboard alone, and answers them with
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

  const ask = async (name: string, owner: ProjectId): Promise<Request> => {
    const threadId = ThreadId.make(`request-navigation-${surface}-${name}`);
    await Effect.runPromise(
      client.rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: owner,
        createdBy: "user",
        creationSource: "web",
        title: `Request ${surface} ${name}`,
        titleRenamed: true,
        modelSelection: { instanceId: input.providerInstanceId, model: "saved-model" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        policySelection: BUILTIN_CHAT_POLICY_BINDING,
      }),
    );
    await page.goto(`${base}/${environmentId}/${threadId}`);
    await chat(threadId).getByTestId("composer-editor").fill(prompt);
    await chat(threadId).getByRole("button", { name: "Submit message", exact: true }).click();
    const requestId = await waitForThread(
      threadId,
      (projection) => projection.runtimeRequests.find(({ status }) => status === "pending")?.id,
    );
    return { threadId, requestId };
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
    await enabled(requestPageButton).waitFor();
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

  enter("asking for approval in two projects");
  const own = await ask("own", projectId);
  const other = await ask("other", otherProjectId);

  enter("opening a request from the project page");
  const origin = await openPage(own);
  await press(enabled(requestPageButton));
  await focusedRequest(own).waitFor();
  NodeAssert.ok(
    page.url().endsWith(`/${environmentId}/${own.threadId}`),
    "The owner's thread opens.",
  );
  await requirePending(own);
  await input.capture(`request-${surface}-opened`);

  enter("returning to the page's focused control");
  await page.evaluate(() => window.history.back());
  await focused(requestPageButton).waitFor();
  NodeAssert.equal(page.url(), origin, "Back returns to the same page and selection.");
  await requirePending(own);

  enter("opening the request from the thread panel");
  await page.keyboard.press("Enter");
  await focusedRequest(own).waitFor();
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

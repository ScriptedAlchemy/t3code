import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  type EnvironmentId,
  type MessageId,
  type NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type ThreadPolicyApproval,
} from "@t3tools/contracts";
import {
  threadRoutingDeclaration,
  threadRoutingDomain,
  threadRoutingIdentity,
} from "@t3tools/plugin-thread-context/thread-routing-metadata";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { Page } from "playwright-core";

import { acquireFeatureSmokeClient } from "./featureSmokeClient.ts";

export interface FeaturePolicyLifecycleSmokeState {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly stop: {
    readonly threadId: ThreadId;
    readonly parentRunId: RunId;
    readonly parentMessageId: MessageId;
    readonly childThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly initialRunId: RunId;
    readonly queuedRunId: RunId;
    readonly queuedMessageId: MessageId;
    readonly proposal: ThreadPolicyApproval;
  };
  readonly decline: {
    readonly threadId: ThreadId;
    readonly proposal: ThreadPolicyApproval;
  };
  readonly restore: {
    readonly threadId: ThreadId;
    readonly proposal: ThreadPolicyApproval;
    readonly childThreadId?: ThreadId;
  };
}

interface LifecycleSmokeOptions {
  readonly page: Page;
  readonly t3Home: string;
  readonly artifactsDir: string;
  readonly onStep: (step: string) => void;
}

type LifecyclePhaseOptions = LifecycleSmokeOptions &
  (
    | { readonly phase: "available" }
    | {
        readonly phase: "missing" | "restored";
        readonly state: FeaturePolicyLifecycleSmokeState;
      }
  );

class FeaturePolicyLifecycleSmokeError extends Schema.TaggedError<
  FeaturePolicyLifecycleSmokeError,
  { readonly brand: unique symbol }
>()("FeaturePolicyLifecycleSmokeError", { stage: Schema.String, cause: Schema.Defect() }) {
  override get message() {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `${this.stage}: ${detail}`;
  }
}

const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const fixturePrefix = "T3_FIXTURE_EVIDENCE:";
const decodeFixtureInput = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      phase: Schema.Literals(["start", "steer"]),
      threadId: ThreadId,
      runId: Schema.String,
      providerTurnId: Schema.String,
      messageId: Schema.String,
      messageText: Schema.String,
    }),
  ),
);
const heldInput = "[fixture:hold]";
const approvalInput = "test-approval";
const routingSelection = {
  kind: {
    pluginId: threadRoutingIdentity.pluginId,
    localId: threadRoutingDeclaration.localId,
    contractVersion: threadRoutingDeclaration.contractVersion,
  },
  configVersion: 1,
  config: { delegate: true },
};
const reviewOwner = {
  pluginId: routingSelection.kind.pluginId,
  domainId: threadRoutingDomain.localId,
  kindLocalId: routingSelection.kind.localId,
  kindContractVersion: routingSelection.kind.contractVersion,
  bindingRevision: 2,
  key: "review",
};

const assertUserMessage = (
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run,
  text: string,
) => {
  const message = projection.messages.find((item) => item.id === run.userMessageId);
  NodeAssert.ok(message, `The input for ${run.id} must be present in the projection.`);
  NodeAssert.equal(message.runId, run.id);
  NodeAssert.equal(message.role, "user");
  NodeAssert.equal(message.text, text);
};

const assertProviderStart = (
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run,
  text: string,
) => {
  assertUserMessage(projection, run, text);
  const starts = projection.messages
    .filter(
      (message) =>
        message.role === "assistant" &&
        message.runId === run.id &&
        !message.streaming &&
        message.text.startsWith(fixturePrefix),
    )
    .map((message) => decodeFixtureInput(message.text.slice(fixturePrefix.length)))
    .filter((input) => input.phase === "start");
  NodeAssert.equal(starts.length, 1, `The provider must receive exactly one start for ${run.id}.`);
  const input = starts[0]!;
  NodeAssert.equal(input.threadId, projection.thread.id);
  NodeAssert.equal(input.runId, run.id);
  NodeAssert.equal(input.messageId, run.userMessageId);
  NodeAssert.ok(input.messageText.endsWith(text));
  NodeAssert.deepEqual(
    projection.providerTurns
      .filter((turn) => turn.runAttemptId === run.activeAttemptId)
      .map((turn) => turn.id),
    [input.providerTurnId],
    `The provider turn must match the recorded start for ${run.id}.`,
  );
};

const assertOwnedRuns = (
  parent: OrchestrationV2ThreadProjection,
  child: OrchestrationV2ThreadProjection,
  parentRun: OrchestrationV2Run,
) => {
  NodeAssert.equal(parent.subagents.length, 1);
  const task = parent.subagents[0]!;
  NodeAssert.equal(task.runId, parentRun.id);
  NodeAssert.equal(task.childThreadId, child.thread.id);
  NodeAssert.deepEqual(task.policyOwnership, reviewOwner);
  NodeAssert.deepEqual(child.thread.policyBinding, BUILTIN_CHAT_POLICY_BINDING);
  NodeAssert.equal(child.thread.lineage.parentThreadId, parent.thread.id);
  for (const run of child.runs) {
    NodeAssert.equal(run.delegatedTaskId, task.id);
    NodeAssert.equal(run.policyWork?.parentThreadId, parent.thread.id);
    NodeAssert.equal(run.policyWork?.parentRunId, parentRun.id);
  }
  return task;
};
const hasFixtureReply = (projection: OrchestrationV2ThreadProjection, runId: RunId) =>
  projection.messages.some(
    (message) =>
      message.runId === runId &&
      message.role === "assistant" &&
      !message.streaming &&
      message.text.startsWith(fixturePrefix),
  );
const hasRunningFixtureTurn = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.some(
    (run) =>
      run.status === "running" &&
      hasFixtureReply(projection, run.id) &&
      projection.providerTurns.some(
        (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
      ),
  );
const approvalInProjection = (
  projection: OrchestrationV2ThreadProjection,
  proposal: ThreadPolicyApproval,
  status: ThreadPolicyApproval["status"],
) =>
  projection.turnItems.some(
    (item) =>
      item.type === "system_notice" &&
      item.policyApproval?.id === proposal.id &&
      item.policyApproval.digest === proposal.digest &&
      item.policyApproval.status === status,
  );
const assertEmptySource = (projection: OrchestrationV2ThreadProjection) => {
  NodeAssert.equal(projection.runs.length, 0);
  NodeAssert.equal(projection.messages.length, 0);
  NodeAssert.equal(projection.subagents.length, 0);
  NodeAssert.equal(projection.providerTurns.length, 0);
};

const checkLifecycle = Effect.fn("FeaturePolicyLifecycleSmoke.check")(function* (
  options: LifecyclePhaseOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* acquireFeatureSmokeClient(
    options.t3Home,
    `packaged-policy-lifecycle-${options.phase}`,
  );
  const config = yield* client[WS_METHODS.serverGetConfig]({});
  const settings = yield* client[WS_METHODS.serverGetSettings]({});
  NodeAssert.equal(settings.continueThreadsAfterServerUpdate, false);
  const environmentId = config.environment.environmentId;
  const projectId = ProjectId.make("packaged-policy-lifecycle-project");
  const stopId = ThreadId.make("packaged-policy-lifecycle-stop");
  const declineId = ThreadId.make("packaged-policy-lifecycle-decline");
  const restoreId = ThreadId.make("packaged-policy-lifecycle-restore");
  const scopeOf = (threadId: ThreadId) => ({ environmentId, projectId, threadId });
  const projection = (threadId: ThreadId) =>
    client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId });
  const approvals = (threadId: ThreadId) =>
    client[ORCHESTRATION_V2_WS_METHODS.listThreadPolicyApprovals]({ scope: scopeOf(threadId) });
  const policy = (threadId: ThreadId) =>
    client[ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy]({ scope: scopeOf(threadId) });
  const observed = new Map<ThreadId, OrchestrationV2ThreadProjection>();
  const waitProjection = (
    threadId: ThreadId,
    accepts: (value: OrchestrationV2ThreadProjection) => boolean,
  ) =>
    client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId }).pipe(
      Stream.mapEffect((item) =>
        item.kind === "snapshot" ? Effect.succeed(item.projection) : projection(threadId),
      ),
      Stream.tap((value) => Effect.sync(() => observed.set(threadId, value))),
      Stream.filter(accepts),
      Stream.runHead,
      Effect.flatMap((result) =>
        Effect.fromOption(
          result,
          () =>
            new FeaturePolicyLifecycleSmokeError({
              stage: "await committed projection",
              cause: threadId,
            }),
        ),
      ),
      Effect.timeout("60 seconds"),
    );
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  if (options.phase === "available") {
    const workspaceRoot = path.join(options.t3Home, "policy-lifecycle-workspace");
    yield* fs.makeDirectory(workspaceRoot, { recursive: true });
    yield* fs.writeFileString(path.join(workspaceRoot, "README.md"), "Policy lifecycle fixture.\n");
    yield* client[WS_METHODS.projectsMutate]({
      type: "project.create",
      commandId: CommandId.make("packaged-policy-lifecycle:create-project"),
      projectId,
      title: "Packaged policy lifecycle",
      workspaceRoot,
    });
    for (const [threadId, title] of [
      [stopId, "Policy lifecycle Stop"],
      [declineId, "Policy lifecycle decline"],
      [restoreId, "Policy lifecycle restoration"],
    ] as const) {
      yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        createdBy: "user",
        creationSource: "web",
        title,
        titleRenamed: true,
        modelSelection: {
          instanceId: ProviderInstanceId.make("federation_fixture_work"),
          model: "saved-model",
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        policySelection: BUILTIN_CHAT_POLICY_BINDING,
      });
      yield* client[ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy]({
        scope: scopeOf(threadId),
        commandId: CommandId.make(`${threadId}:bind`),
        expectedBindingRevision: 1,
        selection: routingSelection,
      });
    }
  } else {
    NodeAssert.equal(environmentId, options.state.environmentId);
    NodeAssert.equal(projectId, options.state.projectId);
  }

  const outcome = yield* Effect.tryPromise({
    try: async () => {
      const { page } = options;
      const editor = page.getByTestId("composer-editor");
      const open = async (threadId: ThreadId) => {
        await page.goto(`t3code://app/#/${environmentId}/${threadId}`);
        await editor.waitFor({ state: "visible" });
      };
      const card = (status = "Approval requested") =>
        page.getByRole("region", { name: status, exact: true });
      const captureCard = async (name: string, status = "Approval requested") => {
        await card(status).waitFor({ state: "visible" });
        await card(status).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(options.artifactsDir, name) });
      };
      const send = async (text: string, action = "Submit message") => {
        await editor.fill(text);
        await page.getByRole("button", { name: action, exact: true }).click();
      };
      const queue = async (text: string) => {
        await editor.fill(text);
        const modifier = await page.evaluate(() =>
          /Mac/.test(navigator.platform) ? "Meta" : "Control",
        );
        await page.keyboard.down(modifier);
        try {
          await page.getByRole("button", { name: "Queue message", exact: true }).click();
        } finally {
          await page.keyboard.up(modifier);
        }
      };
      const pendingProposal = async (threadId: ThreadId, summary: string) => {
        await card().filter({ hasText: summary }).waitFor({ state: "visible" });
        const saved = await run(approvals(threadId));
        NodeAssert.equal(saved.length, 1, `${threadId} must have exactly one approval.`);
        const proposal = saved[0]!;
        NodeAssert.equal(proposal.status, "pending", `${threadId}'s approval must be pending.`);
        NodeAssert.equal(proposal.summary, summary, `${threadId}'s approval must match its card.`);
        return proposal;
      };
      const checkPolicy = async (
        threadId: ThreadId,
        proposal: ThreadPolicyApproval,
        available: boolean,
      ) => {
        const current = await run(policy(threadId));
        NodeAssert.deepEqual(current.binding, { ...routingSelection, revision: 2 });
        NodeAssert.deepEqual(proposal.binding, current.binding);
        NodeAssert.deepEqual(
          current.availability,
          available ? { available: true } : { available: false, reason: "unavailable" },
        );
      };
      const assertApproval = async (
        source: OrchestrationV2ThreadProjection,
        original: ThreadPolicyApproval,
        expectedStatus: ThreadPolicyApproval["status"],
      ) => {
        const threadId = source.thread.id;
        const saved = await run(approvals(threadId));
        NodeAssert.equal(saved.length, 1);
        const record = saved[0]!;
        NodeAssert.equal(record.status, expectedStatus);
        const { status, resolvedAt, resultSequence, ...identity } = record;
        NodeAssert.deepEqual({ ...identity, status: "pending" }, original);
        if (status === "pending") NodeAssert.deepEqual(record, original);
        else NodeAssert.ok(resolvedAt, "A resolved proposal has a resolution time.");
        if (status === "approved" || status === "declined") {
          NodeAssert.equal(typeof resultSequence, "number");
        }
        const cards = source.turnItems.flatMap((item) =>
          item.type === "system_notice" && item.policyApproval ? [item.policyApproval] : [],
        );
        NodeAssert.equal(cards.length, 1, "The transcript shows one approval card.");
        const { resultSequence: _receiptSequence, ...card } = cards[0]!;
        const { resultSequence: _storedSequence, ...expectedCard } = record;
        NodeAssert.deepEqual(card, expectedCard);
        return record;
      };
      const snapshot = async (
        phase: "available" | "missing-before-stop" | "missing" | "restored",
        state: FeaturePolicyLifecycleSmokeState,
      ) => {
        const [parent, child, declined, restored] = await Promise.all([
          run(projection(stopId)),
          run(projection(state.stop.childThreadId)),
          run(projection(declineId)),
          run(projection(restoreId)),
        ]);
        const stopped = phase === "missing" || phase === "restored";
        const acceptedStatus = phase === "available" ? "running" : "cancelled";
        NodeAssert.equal(parent.runs.length, 1);
        const parentRun = parent.runs[0]!;
        NodeAssert.equal(parentRun.id, state.stop.parentRunId);
        NodeAssert.equal(parentRun.userMessageId, state.stop.parentMessageId);
        NodeAssert.equal(parentRun.status, acceptedStatus);
        assertProviderStart(parent, parentRun, heldInput);

        NodeAssert.equal(assertOwnedRuns(parent, child, parentRun).id, state.stop.taskId);
        NodeAssert.equal(child.runs.length, 2);
        const initial = child.runs.find((item) => item.id === state.stop.initialRunId);
        const queued = child.runs.find((item) => item.id === state.stop.queuedRunId);
        NodeAssert.ok(initial);
        NodeAssert.ok(queued);
        NodeAssert.equal(initial.status, acceptedStatus);
        assertProviderStart(child, initial, "Review the parent request: [fixture:hold]");
        NodeAssert.equal(
          queued.userMessageId,
          state.stop.queuedMessageId,
          "The owned follow-up must retain its original input identity.",
        );
        NodeAssert.equal(
          queued.status,
          stopped ? "cancelled" : "queued",
          "Stop must cancel the exact queued follow-up.",
        );
        NodeAssert.equal(queued.startedAt, null, "The queued follow-up must never start.");
        if (phase === "missing-before-stop") NodeAssert.equal(queued.queueHeld, true);
        if (stopped) {
          NodeAssert.ok(
            child.visibleTurnItems.every(
              ({ item }) => item.type !== "user_message" || item.messageId !== queued.userMessageId,
            ),
            "The cancelled unsent follow-up must stay out of the conversation.",
          );
        } else {
          assertUserMessage(child, queued, "Review the follow-up through the same owned child.");
        }

        const proposals = {
          stop: await assertApproval(
            parent,
            state.stop.proposal,
            stopped ? "cancelled" : "pending",
          ),
          decline: await assertApproval(
            declined,
            state.decline.proposal,
            stopped ? "declined" : "pending",
          ),
          restore: await assertApproval(
            restored,
            state.restore.proposal,
            phase === "restored" ? "approved" : "pending",
          ),
        };
        assertEmptySource(declined);
        let restoredChild;
        if (phase === "restored") {
          NodeAssert.ok(state.restore.childThreadId);
          restoredChild = await run(projection(state.restore.childThreadId));
          NodeAssert.equal(
            restored.runs.length,
            2,
            "Restoration must run the approved request and deliver one child result.",
          );
          NodeAssert.equal(
            restoredChild.runs.length,
            1,
            "The restored approval must run the child once.",
          );
          const source = restored.runs.find((item) => item.id === restored.subagents[0]?.runId);
          NodeAssert.ok(source, "The restored child must have an owning parent run.");
          const execution = restoredChild.runs[0]!;
          const task = assertOwnedRuns(restored, restoredChild, source);
          NodeAssert.equal(execution.policyWork?.commandId, state.restore.proposal.sourceCommandId);
          NodeAssert.equal(source.status, "completed");
          NodeAssert.equal(execution.status, "completed");
          assertProviderStart(restored, source, approvalInput);
          assertProviderStart(restoredChild, execution, "Review the parent request: test-approval");
          const wake = restored.runs.find((item) => item.id !== source.id);
          NodeAssert.equal(
            wake?.status,
            "completed",
            "The restored child's wake run must complete.",
          );
          const completionNotices = restored.turnItems.flatMap((item) =>
            item.type === "notification" && item.source.kind === "delegated_task"
              ? [{ runId: item.runId, taskIds: item.source.taskIds }]
              : [],
          );
          NodeAssert.deepEqual(
            completionNotices,
            [{ runId: wake!.id, taskIds: [task.id] }],
            "The restored child's result must appear once in the parent timeline.",
          );
        } else {
          assertEmptySource(restored);
        }

        await run(
          fs.writeFileString(
            path.join(options.artifactsDir, `policy-lifecycle-${phase}.json`),
            await run(
              encodeEvidence({
                phase,
                state,
                parent,
                child,
                declined,
                restored,
                restoredChild,
                proposals,
              }),
            ),
          ),
        );
      };

      if (options.phase === "available") {
        options.onStep("creating held owned work and inert routing proposals through the host UI");
        await page.goto("t3code://app/#/settings/chat");
        const visibility = page
          .getByRole("dialog", { name: "Settings", exact: true })
          .getByRole("combobox", { name: "Tool calls in chat", exact: true });
        await visibility.click();
        await page.getByRole("option", { name: "Show all", exact: true }).click();
        await visibility.filter({ hasText: "Show all" }).waitFor();
        await open(stopId);
        await send(heldInput);
        const started = await run(
          waitProjection(
            stopId,
            (value) => hasRunningFixtureTurn(value) && value.subagents.length === 1,
          ),
        );
        const running = started.runs.find((item) => item.status === "running");
        NodeAssert.ok(running);
        const task = started.subagents[0]!;
        NodeAssert.ok(task.childThreadId);
        const child = await run(waitProjection(task.childThreadId, hasRunningFixtureTurn));
        const initial = child.runs.find((item) => item.status === "running");
        NodeAssert.ok(initial);
        await send("test-enqueue", "Steer message");
        const queued = await run(
          waitProjection(task.childThreadId, (value) =>
            value.runs.some((item) => item.status === "queued"),
          ),
        );
        const followup = queued.runs.find((item) => item.status === "queued");
        NodeAssert.ok(followup);
        // A routing proposal captures an ordinary send; active steering cannot await approval.
        await queue(approvalInput);
        const stopProposal = await pendingProposal(stopId, "Approve this request.");
        await captureCard("policy-lifecycle-available-owned.png");

        const emptyProposal = async (threadId: ThreadId) => {
          await open(threadId);
          await send(approvalInput);
          const proposal = await pendingProposal(
            threadId,
            "Create a review child for this request.",
          );
          await checkPolicy(threadId, proposal, true);
          return { threadId, proposal };
        };
        const state: FeaturePolicyLifecycleSmokeState = {
          environmentId,
          projectId,
          stop: {
            threadId: stopId,
            parentRunId: running.id,
            parentMessageId: running.userMessageId,
            childThreadId: task.childThreadId,
            taskId: task.id,
            initialRunId: initial.id,
            queuedRunId: followup.id,
            queuedMessageId: followup.userMessageId,
            proposal: stopProposal,
          },
          decline: await emptyProposal(declineId),
          restore: await emptyProposal(restoreId),
        };
        await checkPolicy(stopId, stopProposal, true);
        await captureCard("policy-lifecycle-available-empty.png");
        await snapshot("available", state);
        return state;
      }

      const { state } = options;
      for (const entry of [state.stop, state.decline, state.restore]) {
        await checkPolicy(entry.threadId, entry.proposal, options.phase === "restored");
      }
      if (options.phase === "missing") {
        options.onStep("checking persisted proposals and the held queue before missing-code Stop");
        await snapshot("missing-before-stop", state);
        await open(stopId);
        await captureCard("policy-lifecycle-missing-before-stop.png");
        options.onStep("using host Stop to cancel the exact queued owned run without its plugin");
        await editor.fill("");
        const stopButton = page.getByRole("button", { name: "Stop generation", exact: true });
        let stopControl: "composer" | "authenticated-rpc";
        if (await stopButton.isVisible()) {
          stopControl = "composer";
          await stopButton.click();
        } else {
          stopControl = "authenticated-rpc";
          await run(
            client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
              type: "thread.stop",
              commandId: CommandId.make("packaged-policy-lifecycle:stop-missing"),
              threadId: stopId,
            }),
          );
        }
        await run(
          waitProjection(state.stop.childThreadId, (value) =>
            value.runs.some(
              (item) => item.id === state.stop.queuedRunId && item.status === "cancelled",
            ),
          ),
        );
        await run(
          waitProjection(stopId, (value) =>
            approvalInProjection(value, state.stop.proposal, "cancelled"),
          ),
        );
        await captureCard("policy-lifecycle-missing-stopped.png", "Cancelled");

        options.onStep(
          "declining an independent pending routing proposal while its code is missing",
        );
        await open(declineId);
        await card().waitFor({ state: "visible" });
        await card().getByRole("button", { name: "Decline", exact: true }).click();
        await run(
          waitProjection(declineId, (value) =>
            approvalInProjection(value, state.decline.proposal, "declined"),
          ),
        );
        await captureCard("policy-lifecycle-missing-declined.png", "Declined");

        options.onStep("keeping an unavailable approval inert for later restoration");
        await open(restoreId);
        await card().waitFor({ state: "visible" });
        await card().getByRole("button", { name: "Approve", exact: true }).click();
        await card()
          .filter({ has: page.getByRole("status") })
          .filter({
            has: page
              .getByRole("button", { name: "Approve", exact: true })
              .and(page.locator(":enabled")),
          })
          .waitFor({ state: "visible" });
        await captureCard("policy-lifecycle-missing-retained.png");
        await snapshot("missing", state);
        await run(
          fs.writeFileString(
            path.join(options.artifactsDir, "stop-control.json"),
            await run(encodeEvidence({ stopControl })),
          ),
        );
        return state;
      }

      options.onStep("approving the unchanged proposal after restoring its exact routing release");
      const pending = await run(projection(restoreId));
      await assertApproval(pending, state.restore.proposal, "pending");
      assertEmptySource(pending);
      await open(restoreId);
      await captureCard("policy-lifecycle-restored-pending.png");
      await card().getByRole("button", { name: "Approve", exact: true }).click();
      const approved = await run(
        waitProjection(
          restoreId,
          (value) =>
            approvalInProjection(value, state.restore.proposal, "approved") &&
            value.subagents.some((item) => item.completionDelivery?.state === "delivered") &&
            value.runs.every(
              (item) => item.status === "completed" && hasFixtureReply(value, item.id),
            ),
        ),
      );
      const restoredChildId = approved.subagents[0]!.childThreadId;
      NodeAssert.ok(restoredChildId);
      await run(
        waitProjection(
          restoredChildId,
          (value) =>
            value.runs.length === 1 &&
            value.runs[0]?.status === "completed" &&
            hasFixtureReply(value, value.runs[0].id),
        ),
      );
      // The completed replies can move the original approval outside the virtualized transcript.
      await page.locator(".messages-timeline-scroll").press("Home");
      await captureCard("policy-lifecycle-restored-approved.png", "Approved");
      const finalState: FeaturePolicyLifecycleSmokeState = {
        ...state,
        restore: { ...state.restore, childThreadId: restoredChildId },
      };
      await snapshot("restored", finalState);
      return finalState;
    },
    catch: (cause) => new FeaturePolicyLifecycleSmokeError({ stage: options.phase, cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.gen(function* () {
        const ids = [stopId, declineId, restoreId];
        if (options.phase !== "available") ids.push(options.state.stop.childThreadId);
        const threads = yield* Effect.forEach(ids, (threadId) =>
          Effect.gen(function* () {
            const latest = yield* projection(threadId).pipe(
              Effect.timeout("5 seconds"),
              Effect.catchCause(() => Effect.succeed(observed.get(threadId))),
            );
            return {
              threadId,
              runs: latest?.runs.map(({ id, status, activeAttemptId, queueHeld, policyWork }) => ({
                id,
                status,
                activeAttemptId,
                queueHeld,
                policyWork,
              })),
              approvals: yield* approvals(threadId).pipe(
                Effect.timeout("5 seconds"),
                Effect.catchCause(() => Effect.succeed([])),
              ),
            };
          }),
        );
        yield* fs.writeFileString(
          path.join(options.artifactsDir, `policy-lifecycle-${options.phase}-failure.json`),
          yield* encodeEvidence({
            error: error.message,
            cause: error.cause instanceof Error ? error.cause.stack : String(error.cause),
            threads,
          }),
        );
      }).pipe(Effect.ignoreCause),
    ),
  );
  return outcome;
});

export const runFeaturePolicyLifecycleSmoke = (options: LifecyclePhaseOptions) =>
  Effect.runPromise(
    checkLifecycle(options).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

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
  type OrchestrationV2ThreadProjection,
  type RunId,
  type ThreadPolicyApproval,
} from "@t3tools/contracts";
import {
  threadRoutingDeclaration,
  threadRoutingIdentity,
} from "@t3tools/plugin-thread-context/thread-routing-metadata";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { Page } from "playwright-core";

import { readFeaturePolicyLifecycleSmokeEvidence } from "./featurePolicyLifecycleSmokeEvidence.ts";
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
    readonly stopCommandId?: CommandId;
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

class FeaturePolicyLifecycleSmokeError extends Schema.TaggedError<FeaturePolicyLifecycleSmokeError>()(
  "FeaturePolicyLifecycleSmokeError",
  { stage: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `${this.stage}: ${detail}`;
  }
}

const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const hasFixtureReply = (projection: OrchestrationV2ThreadProjection, runId: RunId) =>
  projection.messages.some(
    (message) =>
      message.runId === runId &&
      message.role === "assistant" &&
      message.text.startsWith("T3_FIXTURE_EVIDENCE:"),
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
        selection: {
          kind: {
            pluginId: threadRoutingIdentity.pluginId,
            localId: threadRoutingDeclaration.localId,
            contractVersion: threadRoutingDeclaration.contractVersion,
          },
          configVersion: 1,
          config: { delegate: true },
        },
      });
    }
  } else {
    NodeAssert.equal(environmentId, options.state.environmentId);
    NodeAssert.equal(projectId, options.state.projectId);
    NodeAssert.equal(stopId, options.state.stop.threadId);
    NodeAssert.equal(declineId, options.state.decline.threadId);
    NodeAssert.equal(restoreId, options.state.restore.threadId);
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
      const pendingProposal = async (threadId: ThreadId) => {
        await card().waitFor({ state: "visible" });
        const saved = await run(approvals(threadId));
        NodeAssert.equal(saved.length, 1);
        const proposal = saved[0]!;
        NodeAssert.equal(proposal.status, "pending");
        NodeAssert.ok(approvalInProjection(await run(projection(threadId)), proposal, "pending"));
        return proposal;
      };
      const checkPolicy = async (
        threadId: ThreadId,
        proposal: ThreadPolicyApproval,
        available: boolean,
      ) => {
        const current = await run(policy(threadId));
        NodeAssert.deepEqual(current.binding, proposal.binding);
        NodeAssert.deepEqual(
          current.availability,
          available ? { available: true } : { available: false, reason: "unavailable" },
        );
        return current;
      };
      const snapshot = async (
        phase: "available" | "missing-before-stop" | "missing" | "restored",
        state: FeaturePolicyLifecycleSmokeState,
      ) => {
        const durable = readFeaturePolicyLifecycleSmokeEvidence(
          path.join(options.t3Home, "userdata/statev2.sqlite"),
          { ...state, phase },
        );
        await run(
          fs.writeFileString(
            path.join(options.artifactsDir, `policy-lifecycle-${phase}.json`),
            await run(encodeEvidence({ phase, state, durable })),
          ),
        );
        return durable;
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
        await send("[fixture:hold]");
        const started = await run(
          waitProjection(
            stopId,
            (value) => hasRunningFixtureTurn(value) && value.subagents.length === 1,
          ),
        );
        NodeAssert.equal(started.runs.length, 1);
        const parent = started.runs[0]!;
        const task = started.subagents[0]!;
        NodeAssert.ok(task.childThreadId);
        const child = await run(waitProjection(task.childThreadId, hasRunningFixtureTurn));
        NodeAssert.equal(child.runs.length, 1);
        const initial = child.runs[0]!;
        NodeAssert.equal(initial.policyWork?.origin, "create");
        NodeAssert.equal(initial.policyWork.parentRunId, parent.id);
        NodeAssert.equal(child.thread.policyBinding?.kind.pluginId, "t3.chat");
        await send("test-enqueue", "Steer message");
        const queued = await run(
          waitProjection(task.childThreadId, (value) =>
            value.runs.some(
              (item) => item.policyWork?.key === "follow-up" && item.status === "queued",
            ),
          ),
        );
        NodeAssert.equal(queued.runs.length, 2);
        const followup = queued.runs.find((item) => item.policyWork?.key === "follow-up")!;
        NodeAssert.equal(followup.policyWork?.parentRunId, parent.id);
        NodeAssert.ok(followup.activeAttemptId);
        const queuedAttempt = queued.attempts.find((item) => item.id === followup.activeAttemptId);
        NodeAssert.ok(queuedAttempt);
        NodeAssert.equal(queuedAttempt.status, "pending");
        NodeAssert.equal(queuedAttempt.startedAt, null);
        NodeAssert.equal(queuedAttempt.providerTurnId, null);
        NodeAssert.equal(
          queued.providerTurns.some((item) => item.runAttemptId === queuedAttempt.id),
          false,
        );
        // A routing proposal captures an ordinary send; active steering cannot await approval.
        await queue("test-approval");
        const stopProposal = await pendingProposal(stopId);
        NodeAssert.equal((await run(projection(stopId))).runs.length, 1);
        await captureCard("policy-lifecycle-available-owned.png");

        const emptyProposal = async (threadId: ThreadId) => {
          await open(threadId);
          await send("test-approval");
          const proposal = await pendingProposal(threadId);
          assertEmptySource(await run(projection(threadId)));
          await checkPolicy(threadId, proposal, true);
          return { threadId, proposal };
        };
        const state: FeaturePolicyLifecycleSmokeState = {
          environmentId,
          projectId,
          stop: {
            threadId: stopId,
            parentRunId: parent.id,
            parentMessageId: parent.userMessageId,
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
        const durable = await snapshot("available", state);
        return { state, durable, phase: options.phase };
      }

      const { state } = options;
      for (const entry of [state.stop, state.decline, state.restore]) {
        await checkPolicy(entry.threadId, entry.proposal, options.phase === "restored");
      }
      if (options.phase === "missing") {
        options.onStep("checking persisted proposals and the held queue before missing-code Stop");
        for (const entry of [state.stop, state.decline, state.restore]) {
          NodeAssert.deepEqual(await run(approvals(entry.threadId)), [entry.proposal]);
        }
        const childBefore = await run(projection(state.stop.childThreadId));
        NodeAssert.equal(
          childBefore.runs.find((item) => item.id === state.stop.queuedRunId)?.status,
          "queued",
        );
        NodeAssert.equal(
          childBefore.runs.find((item) => item.id === state.stop.queuedRunId)?.queueHeld,
          true,
        );
        NodeAssert.equal(
          childBefore.runs.find((item) => item.id === state.stop.initialRunId)?.status,
          "cancelled",
        );
        NodeAssert.equal(
          (await run(projection(stopId))).runs.find((item) => item.id === state.stop.parentRunId)
            ?.status,
          "cancelled",
        );
        assertEmptySource(await run(projection(declineId)));
        assertEmptySource(await run(projection(restoreId)));
        await snapshot("missing-before-stop", state);
        await open(stopId);
        await captureCard("policy-lifecycle-missing-before-stop.png");
        options.onStep("using host Stop to cancel the exact queued owned run without its plugin");
        await editor.fill("");
        const stopButton = page.getByRole("button", { name: "Stop generation", exact: true });
        let stopControl: "composer" | "authenticated-rpc";
        const stopCommandId = CommandId.make("packaged-policy-lifecycle:stop-missing");
        if (await stopButton.isVisible()) {
          stopControl = "composer";
          await stopButton.click();
        } else {
          stopControl = "authenticated-rpc";
          await run(
            client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
              type: "thread.stop",
              commandId: stopCommandId,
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
        const declined = await run(
          waitProjection(declineId, (value) =>
            approvalInProjection(value, state.decline.proposal, "declined"),
          ),
        );
        assertEmptySource(declined);
        await captureCard("policy-lifecycle-missing-declined.png", "Declined");

        options.onStep("keeping an unavailable approval inert for later restoration");
        await open(restoreId);
        await card().waitFor({ state: "visible" });
        await card().getByRole("button", { name: "Approve", exact: true }).click();
        await card()
          .getByRole("status")
          .filter({ hasText: "The response was not accepted. The request may have changed." })
          .waitFor();
        NodeAssert.deepEqual(await run(approvals(restoreId)), [state.restore.proposal]);
        assertEmptySource(await run(projection(restoreId)));
        await captureCard("policy-lifecycle-missing-retained.png");
        const missingState: FeaturePolicyLifecycleSmokeState =
          stopControl === "authenticated-rpc"
            ? { ...state, stop: { ...state.stop, stopCommandId } }
            : state;
        const durable = await snapshot("missing", missingState);
        return { state: missingState, durable, phase: options.phase, stopControl };
      }

      options.onStep("approving the unchanged proposal after restoring its exact routing release");
      NodeAssert.deepEqual(await run(approvals(restoreId)), [state.restore.proposal]);
      assertEmptySource(await run(projection(restoreId)));
      await open(restoreId);
      await captureCard("policy-lifecycle-restored-pending.png");
      await card().getByRole("button", { name: "Approve", exact: true }).click();
      const approved = await run(
        waitProjection(
          restoreId,
          (value) =>
            approvalInProjection(value, state.restore.proposal, "approved") &&
            value.subagents.length === 1 &&
            value.runs.some(
              (item) => item.status === "completed" && hasFixtureReply(value, item.id),
            ),
        ),
      );
      const restoredChildId = approved.subagents[0]!.childThreadId;
      NodeAssert.ok(restoredChildId);
      const restoredChild = await run(
        waitProjection(
          restoredChildId,
          (value) =>
            value.runs.length === 1 &&
            value.runs[0]?.status === "completed" &&
            hasFixtureReply(value, value.runs[0].id),
        ),
      );
      NodeAssert.equal(restoredChild.thread.policyBinding?.kind.pluginId, "t3.chat");
      NodeAssert.equal(restoredChild.thread.lineage.parentThreadId, restoreId);
      NodeAssert.equal(restoredChild.runs[0]?.policyWork?.origin, "create");
      await captureCard("policy-lifecycle-restored-approved.png", "Approved");
      const finalState: FeaturePolicyLifecycleSmokeState = {
        ...state,
        restore: { ...state.restore, childThreadId: restoredChildId },
      };
      const stopped = await run(projection(state.stop.childThreadId));
      NodeAssert.equal(stopped.runs.length, 2);
      NodeAssert.equal(
        stopped.runs.find((item) => item.id === state.stop.queuedRunId)?.status,
        "cancelled",
      );
      NodeAssert.equal((await run(approvals(stopId)))[0]?.status, "cancelled");
      NodeAssert.equal((await run(approvals(declineId)))[0]?.status, "declined");
      assertEmptySource(await run(projection(declineId)));
      const durable = await snapshot("restored", finalState);
      return {
        state: finalState,
        durable,
        phase: options.phase,
        recovery: "public-status-and-durable-identities",
        fixtureNativeSessionResumeClaimed: false,
      };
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
  yield* fs.writeFileString(
    path.join(options.artifactsDir, `feature-policy-lifecycle-${options.phase}.json`),
    yield* encodeEvidence(outcome),
  );
  return outcome.state;
});

export const runFeaturePolicyLifecycleSmoke = (options: LifecyclePhaseOptions) =>
  Effect.runPromise(
    checkLifecycle(options).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

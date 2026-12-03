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
  type OrchestrationV2ThreadProjection,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import {
  contextNotesDomain,
  contextNotesIdentity,
  writeContextNote,
} from "@t3tools/plugin-thread-context/context-notes-metadata";
import {
  threadContinuationDeclaration,
  threadContinuationIdentity,
} from "@t3tools/plugin-thread-context/thread-continuation-metadata";
import {
  threadRoutingDeclaration,
  threadRoutingIdentity,
} from "@t3tools/plugin-thread-context/thread-routing-metadata";
import {
  FIXTURE_PROVIDER_EVIDENCE_PREFIX,
  FixtureProviderEvidence,
} from "@t3tools/provider-fixture/conformance-evidence";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { Page } from "playwright-core";

import { readFeatureCompositionSmokeEvidence } from "./featureCompositionSmokeEvidence.ts";
import { readFeatureIndexSmokeEvidence } from "./featureIndexSmokeEvidence.ts";
import { checkFeatureProviderDeliverySmoke } from "./featureProviderDeliverySmoke.ts";
import { acquireFeatureSmokeClient } from "./featureSmokeClient.ts";

class FeatureCompositionSmokeError extends Schema.TaggedError<FeatureCompositionSmokeError>()(
  "FeatureCompositionSmokeError",
  { stage: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `${this.stage}: ${detail}`;
  }
}

const decodeFixtureEvidence = Schema.decodeUnknownSync(FixtureProviderEvidence);
const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const POLICY_MARKER = "[Plugin context: t3/context-policy-fixture/policy/policy]";
const NOTE_MARKER = "[Plugin context: t3/context-notes-fixture/notes/note]";

const providerEvidence = (projection: OrchestrationV2ThreadProjection) =>
  projection.messages.flatMap((message) =>
    message.role === "assistant" && message.text.startsWith(FIXTURE_PROVIDER_EVIDENCE_PREFIX)
      ? [decodeFixtureEvidence(message.text.slice(FIXTURE_PROVIDER_EVIDENCE_PREFIX.length))]
      : [],
  );

interface CompositionSmokeOptions {
  readonly page: Page;
  readonly t3Home: string;
  readonly artifactsDir: string;
  readonly resource: { readonly root: string; readonly file: string; readonly sha256: string };
  readonly onStep: (step: string) => void;
  readonly readLayout: (itemTestId: string) => Promise<unknown>;
}

const checkComposition = Effect.fn("FeatureCompositionSmoke.check")(function* (
  options: CompositionSmokeOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* acquireFeatureSmokeClient(options.t3Home);
  const config = yield* client[WS_METHODS.serverGetConfig]({});
  const environmentId = config.environment.environmentId;
  const projectId = ProjectId.make("packaged-composition-project");
  const ordinaryId = ThreadId.make("packaged-composition-ordinary");
  const continuationId = ThreadId.make("packaged-composition-continuation");
  const routingId = ThreadId.make("packaged-composition-routing");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("federation_fixture_work"),
    model: "saved-model",
  };
  const workspaceRoot = path.join(options.t3Home, "composition-workspace");
  yield* fs.makeDirectory(workspaceRoot, { recursive: true });
  yield* fs.writeFileString(
    path.join(workspaceRoot, "README.md"),
    "Packaged composition fixture.\n",
  );
  yield* client[WS_METHODS.projectsMutate]({
    type: "project.create",
    commandId: CommandId.make("packaged-composition-create-project"),
    projectId,
    title: "Packaged composition",
    workspaceRoot,
  });
  const scopeOf = (threadId: ThreadId) => ({ environmentId, projectId, threadId });
  for (const [threadId, title] of [
    [ordinaryId, "Composition ordinary chat"],
    [continuationId, "Composition continuation"],
    [routingId, "Composition routing"],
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
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      policySelection: BUILTIN_CHAT_POLICY_BINDING,
    });
  }
  const rebind = (threadId: ThreadId, selection: ThreadPolicySelection) =>
    client[ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy]({
      scope: scopeOf(threadId),
      commandId: CommandId.make(`${threadId}:bind`),
      expectedBindingRevision: 1,
      selection,
    });
  yield* rebind(continuationId, {
    kind: {
      pluginId: threadContinuationIdentity.pluginId,
      localId: threadContinuationDeclaration.localId,
      contractVersion: threadContinuationDeclaration.contractVersion,
    },
    configVersion: 1,
    config: { followups: 1, requireApproval: true },
  });
  yield* rebind(routingId, {
    kind: {
      pluginId: threadRoutingIdentity.pluginId,
      localId: threadRoutingDeclaration.localId,
      contractVersion: threadRoutingDeclaration.contractVersion,
    },
    configVersion: 1,
    config: { delegate: true },
  });

  const projection = (threadId: ThreadId) =>
    client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId });
  // A settled wake is rendered as a notification, so bounded history can omit its input message.
  const readRoutingProjection = Effect.fn("FeatureCompositionSmoke.readRoutingProjection")(() =>
    client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
      threadId: routingId,
      acceptBoundedSnapshot: false,
    }).pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.flatMap(([snapshot]) =>
        snapshot?.kind === "snapshot"
          ? Effect.succeed(snapshot.projection)
          : Effect.fail(
              new FeatureCompositionSmokeError({
                stage: "read routing snapshot",
                cause: routingId,
              }),
            ),
      ),
    ),
  );
  const observedProjections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
  const waitProjection = (
    threadId: ThreadId,
    accepts: (value: OrchestrationV2ThreadProjection) => boolean,
  ) =>
    client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId }).pipe(
      Stream.mapEffect((item) =>
        item.kind === "snapshot" ? Effect.succeed(item.projection) : projection(threadId),
      ),
      Stream.tap((value) =>
        Effect.sync(() => {
          observedProjections.set(threadId, value);
        }),
      ),
      Stream.filter(accepts),
      Stream.runHead,
      Effect.flatMap((result) =>
        Effect.fromOption(
          result,
          () =>
            new FeatureCompositionSmokeError({
              stage: "await committed projection",
              cause: threadId,
            }),
        ),
      ),
      Effect.timeout("60 seconds"),
    );
  const approvals = (threadId: ThreadId) =>
    client[ORCHESTRATION_V2_WS_METHODS.listThreadPolicyApprovals]({ scope: scopeOf(threadId) });
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const evidence = yield* Effect.tryPromise({
    try: async () => {
      const { page } = options;
      const editor = page.getByTestId("composer-editor");
      const open = async (threadId: ThreadId) => {
        await page.goto(`t3code://app/#/${environmentId}/${threadId}`);
        await editor.waitFor({ state: "visible" });
        await page.getByTestId("federated-composer-compact").waitFor({ state: "visible" });
        await page.getByTestId("federated-index").waitFor({ state: "visible" });
      };
      const send = async (text: string, action = "Submit message") => {
        await editor.fill(text);
        await page.getByRole("button", { name: action, exact: true }).click();
      };
      const pendingApproval = () =>
        page.getByRole("region", { name: "Approval requested", exact: true });
      const screenshot = (name: string) =>
        page.screenshot({ path: path.join(options.artifactsDir, name) });
      const setVisibility = async (
        label: "Show all" | "Hide successful" | "Hide all" | "Zen",
        threadId: ThreadId,
      ) => {
        await page.goto("t3code://app/#/settings/chat");
        const setting = page
          .getByRole("dialog", { name: "Settings", exact: true })
          .getByRole("combobox", { name: "Tool calls in chat", exact: true });
        await setting.click();
        await page.getByRole("option", { name: label, exact: true }).click();
        await setting.filter({ hasText: label }).waitFor();
        await open(threadId);
      };

      options.onStep("sending context through the real packaged provider");
      await open(ordinaryId);
      await send("[fixture:hold]");
      const started = await run(
        waitProjection(ordinaryId, (value) => providerEvidence(value).length === 1),
      );
      const start = providerEvidence(started)[0]!;
      NodeAssert.equal(start.phase, "start");
      NodeAssert.equal(start.threadId, ordinaryId);
      NodeAssert.equal(start.instanceId, modelSelection.instanceId);
      NodeAssert.ok(start.messageText.includes(POLICY_MARKER));
      NodeAssert.ok(start.messageText.includes(NOTE_MARKER));
      NodeAssert.ok(
        start.messageText.indexOf(POLICY_MARKER) < start.messageText.indexOf(NOTE_MARKER),
      );
      NodeAssert.equal(
        started.messages.find((message) => message.id === start.messageId)?.text,
        "[fixture:hold]",
      );
      NodeAssert.equal(started.thread.policyBinding?.kind.pluginId, "t3.chat");

      options.onStep("running the packaged helper while the ordinary provider turn remains active");
      await editor.fill("Retain this draft across the combined fixture actions.");
      const draft = await editor.textContent();
      await page
        .getByTestId("federated-index-status")
        .filter({ hasText: "Fixture index ready" })
        .waitFor();
      await options.readLayout("federated-index-item");
      await page.getByTestId("federated-index").click();
      await page
        .getByTestId("federated-index-status")
        .filter({ hasText: "Indexed 3/3 files · 7 symbols" })
        .waitFor();
      await page.getByText("Index complete: 3 files, 7 symbols.", { exact: true }).waitFor();
      NodeAssert.equal(await editor.textContent(), draft);
      NodeAssert.ok(
        (await run(projection(ordinaryId))).runs.some(
          (item) => item.id === start.runId && item.status === "running",
        ),
      );
      const index = readFeatureIndexSmokeEvidence(
        path.join(options.t3Home, "userdata/statev2.sqlite"),
      );
      const layout = await options.readLayout("federated-index-item");
      await screenshot("composition-index-active.png");

      options.onStep("remounting the combined view without restarting work or losing the draft");
      await open(continuationId);
      await page
        .getByTestId("federated-index-status")
        .filter({ hasText: "Fixture index ready" })
        .waitFor();
      await open(ordinaryId);
      await page
        .getByTestId("federated-index-status")
        .filter({ hasText: "Indexed 3/3 files · 7 symbols" })
        .waitFor();
      NodeAssert.equal(await editor.textContent(), draft);
      await screenshot("composition-draft-restored.png");

      const notes = config.featurePlugins?.find(
        (item) => item.pluginId === contextNotesIdentity.pluginId,
      );
      NodeAssert.ok(notes?.available && notes.generation);
      options.onStep(
        "deleting an optional source through authenticated RPC and steering the held turn",
      );
      await run(
        client[WS_METHODS.pluginsCommand]({
          ...contextNotesIdentity,
          generation: notes.generation,
          domainId: contextNotesDomain.localId,
          commandName: writeContextNote.localId,
          commandVersion: writeContextNote.version,
          requestId: "packaged-composition-remove-note-request",
          commandId: CommandId.make("packaged-composition-remove-note"),
          scope: scopeOf(ordinaryId),
          input: { text: null },
        }),
      );
      await send("[fixture:complete]", "Steer message");
      const steered = await run(
        waitProjection(
          ordinaryId,
          (value) =>
            providerEvidence(value).some((item) => item.phase === "steer") &&
            value.runs.some((item) => item.id === start.runId && item.status === "completed"),
        ),
      );
      const steer = providerEvidence(steered).find((item) => item.phase === "steer")!;
      NodeAssert.equal(steer.runId, start.runId);
      NodeAssert.equal(steer.providerTurnId, start.providerTurnId);
      NodeAssert.ok(steer.messageText.includes(POLICY_MARKER));
      NodeAssert.equal(steer.messageText.includes(NOTE_MARKER), false);
      NodeAssert.equal(
        steered.messages.find((message) => message.id === steer.messageId)?.text,
        "[fixture:complete]",
      );

      options.onStep("stopping a separate held turn through the host control");
      await send("[fixture:hold]");
      const held = await run(
        waitProjection(
          ordinaryId,
          (value) => providerEvidence(value).filter((item) => item.phase === "start").length === 2,
        ),
      );
      const stop = providerEvidence(held).find(
        (item) => item.phase === "start" && item.runId !== start.runId,
      )!;
      await page.getByRole("button", { name: "Stop generation", exact: true }).click();
      await run(
        waitProjection(ordinaryId, (value) =>
          value.runs.some(
            (item) =>
              item.id === stop.runId &&
              (item.status === "interrupted" || item.status === "cancelled"),
          ),
        ),
      );
      await screenshot("composition-host-stop.png");

      options.onStep("approving exactly one real continuation through the host card");
      await open(continuationId);
      await send("[fixture:complete]");
      await pendingApproval()
        .filter({ hasText: "Review the captured continuation decision." })
        .waitFor();
      const beforeContinuation = await run(projection(continuationId));
      const origin = providerEvidence(beforeContinuation)[0]!;
      NodeAssert.equal(beforeContinuation.runs.length, 1);
      NodeAssert.equal(beforeContinuation.runs[0]?.status, "completed");
      const firstApprovals = await run(approvals(continuationId));
      NodeAssert.deepEqual(
        firstApprovals.map(({ status }) => status),
        ["pending"],
      );
      await pendingApproval().scrollIntoViewIfNeeded();
      await screenshot("composition-continuation-pending.png");
      const continuationCard = pendingApproval().filter({
        hasText: "Review the captured continuation decision.",
      });
      for (const visibility of ["Hide successful", "Hide all", "Zen"] as const) {
        await setVisibility(visibility, continuationId);
        await continuationCard.waitFor();
      }
      await pendingApproval().scrollIntoViewIfNeeded();
      await screenshot("composition-continuation-zen-pending.png");
      await pendingApproval().getByRole("button", { name: "Approve", exact: true }).click();
      options.onStep("awaiting the approved continuation's two completed runs");
      const continued = await run(
        waitProjection(
          continuationId,
          (value) =>
            value.runs.length === 2 && value.runs.every((item) => item.status === "completed"),
        ),
      );
      const followup = providerEvidence(continued).find((item) => item.runId !== origin.runId)!;
      NodeAssert.ok(followup);
      options.onStep("finding the second continuation approval in the host timeline");
      await pendingApproval()
        .filter({ hasText: "Review the captured continuation decision." })
        .waitFor();
      await pendingApproval().scrollIntoViewIfNeeded();
      await screenshot("composition-continuation-zen-second.png");
      const [completionApproval] = (await run(approvals(continuationId))).filter(
        (item) => item.status === "pending",
      );
      NodeAssert.ok(completionApproval);
      await pendingApproval().getByRole("button", { name: "Decline", exact: true }).click();
      const declined = await run(
        waitProjection(continuationId, (value) =>
          value.turnItems.some(
            (item) =>
              item.type === "system_notice" &&
              item.policyApproval?.id === completionApproval.id &&
              item.policyApproval.status === "declined",
          ),
        ),
      );
      await pendingApproval().waitFor({ state: "hidden" });
      const terminalApprovals = await run(approvals(continuationId));
      NodeAssert.deepEqual(terminalApprovals.map((item) => item.status).sort(), [
        "approved",
        "declined",
      ]);
      NodeAssert.equal(declined.runs.length, 2);
      await setVisibility("Show all", continuationId);
      await page.getByRole("region", { name: "Declined", exact: true }).waitFor();
      await page.getByRole("region", { name: "Declined", exact: true }).scrollIntoViewIfNeeded();
      await screenshot("composition-continuation-bounded.png");

      options.onStep("approving routed child work through the host card");
      await open(routingId);
      const routingRequestText = "test-approval";
      await send(routingRequestText);
      await pendingApproval()
        .filter({ hasText: "Create a review child for this request." })
        .waitFor();
      const beforeRouting = await run(projection(routingId));
      NodeAssert.equal(beforeRouting.runs.length, 0);
      NodeAssert.equal(beforeRouting.messages.length, 0);
      NodeAssert.equal(beforeRouting.subagents.length, 0);
      const [routingApproval] = await run(approvals(routingId));
      NodeAssert.equal(routingApproval?.status, "pending");
      await pendingApproval().scrollIntoViewIfNeeded();
      await screenshot("composition-routing-pending.png");
      options.onStep("remounting the pending routing proposal in Zen before approving it");
      await setVisibility("Zen", routingId);
      const routingCard = pendingApproval().filter({
        hasText: "Create a review child for this request.",
      });
      await routingCard.waitFor();
      await open(ordinaryId);
      await open(routingId);
      await routingCard.waitFor();
      const remountedProposals = await run(approvals(routingId));
      NodeAssert.deepEqual(
        remountedProposals.map(({ id, status }) => ({ id, status })),
        [{ id: routingApproval.id, status: "pending" }],
      );
      await pendingApproval().scrollIntoViewIfNeeded();
      await screenshot("composition-routing-zen-pending.png");
      await pendingApproval().getByRole("button", { name: "Approve", exact: true }).click();
      const routed = await run(
        waitProjection(routingId, (value) =>
          value.subagents.some((item) => item.childThreadId !== null),
        ),
      );
      const owned = routed.subagents.filter((item) => item.childThreadId !== null);
      NodeAssert.equal(owned.length, 1);
      const childThreadId = owned[0]!.childThreadId!;
      const child = await run(
        waitProjection(childThreadId, (value) =>
          value.runs.some((item) => item.status === "completed"),
        ),
      );
      NodeAssert.equal(child.thread.policyBinding?.kind.pluginId, "t3.chat");
      NodeAssert.equal(child.thread.lineage.parentThreadId, routingId);
      NodeAssert.ok(providerEvidence(child).length > 0);
      options.onStep("verifying automatic delivery of the delegated result");
      const ownedTaskId = owned[0]!.id;
      await run(
        waitProjection(routingId, (value) =>
          value.subagents.some(
            (task) => task.id === ownedTaskId && task.completionDelivery?.state === "delivered",
          ),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new FeatureCompositionSmokeError({ stage: "automatic delegated completion", cause }),
          ),
        ),
      );
      const completedRouting = await run(
        readRoutingProjection().pipe(Effect.timeout("60 seconds")),
      );
      NodeAssert.deepEqual(
        completedRouting.subagents.map(({ id }) => id),
        [ownedTaskId],
        "Receiving an automatic delegated result must leave exactly the original child.",
      );
      NodeAssert.equal(completedRouting.runs.length, 2);
      const routingRequest = completedRouting.messages.find(
        (item) =>
          item.role === "user" && item.createdBy === "user" && item.text === routingRequestText,
      );
      NodeAssert.ok(routingRequest, "The approved routing request must be in the conversation.");
      const approvedRun = completedRouting.runs.find(
        (item) => item.userMessageId === routingRequest.id,
      );
      NodeAssert.ok(
        approvedRun,
        "Approving the routing request must start a run for that message.",
      );
      NodeAssert.equal(
        owned[0]!.runId,
        approvedRun.id,
        "The approved run must own the child task.",
      );
      const routedStart = providerEvidence(completedRouting).find(
        (item) =>
          item.phase === "start" &&
          item.runId === approvedRun.id &&
          item.messageId === routingRequest.id,
      );
      NodeAssert.ok(routedStart, "The provider must receive the approved routing request.");
      const completionMessages = completedRouting.messages.filter(
        (item) => item.delegatedCompletion !== undefined,
      );
      NodeAssert.equal(
        completionMessages.length,
        1,
        "The child result must produce one wake message.",
      );
      const completionMessage = completionMessages[0]!;
      NodeAssert.equal(
        completionMessage.delegatedCompletion?.parentRunId,
        approvedRun.id,
        "The wake message must be attributed to the run created by the routing approval.",
      );
      NodeAssert.deepEqual(completionMessage.delegatedCompletion?.taskIds, [ownedTaskId]);
      NodeAssert.equal(completionMessage.role, "user");
      NodeAssert.equal(completionMessage.createdBy, "agent");
      NodeAssert.equal(completionMessage.creationSource, "server");
      const completionRunId = completionMessage.runId;
      NodeAssert.ok(completionRunId && completionRunId !== approvedRun.id);
      const completionRun = completedRouting.runs.find((item) => item.id === completionRunId);
      NodeAssert.equal(completionRun?.userMessageId, completionMessage.id);
      NodeAssert.equal(
        completionRun?.status,
        "completed",
        "The automatic delegated result must reach a completed parent run.",
      );
      const completionReplies = providerEvidence(completedRouting).filter(
        (item) => item.runId === completionRunId,
      );
      NodeAssert.equal(completionReplies.length, 1);
      NodeAssert.equal(completionReplies[0]?.messageId, completionMessage.id);
      NodeAssert.equal((await run(approvals(routingId))).length, 1);
      await screenshot("composition-routing-approved.png");

      options.onStep("verifying persisted provider delivery and policy decisions");
      const durable = readFeatureCompositionSmokeEvidence(
        path.join(options.t3Home, "userdata/statev2.sqlite"),
        {
          environmentId,
          projectId,
          ordinary: {
            threadId: ordinaryId,
            runId: start.runId,
            startMessageId: start.messageId,
            steerMessageId: steer.messageId,
            stopRunId: stop.runId,
            stopMessageId: stop.messageId,
          },
          continuation: {
            threadId: continuationId,
            originRunId: origin.runId,
            followupRunId: followup.runId,
            originMessageId: origin.messageId,
          },
          routing: {
            threadId: routingId,
            runId: approvedRun.id,
            messageId: routingRequest.id,
            childThreadId,
            completionRunId,
            completionMessageId: completionMessage.id,
          },
        },
      );
      await setVisibility("Show all", ordinaryId);
      await page
        .getByTestId("federated-index-status")
        .filter({ hasText: "Indexed 3/3 files · 7 symbols" })
        .waitFor();
      NodeAssert.deepEqual(
        readFeatureIndexSmokeEvidence(path.join(options.t3Home, "userdata/statev2.sqlite")),
        index,
      );
      await screenshot("composition-final.png");
      options.onStep("retaining uncertainty after the provider consumes an unacknowledged input");
      const uncertainDelivery = await run(
        checkFeatureProviderDeliverySmoke({
          t3Home: options.t3Home,
          environmentId,
          projectId,
        }).pipe(Effect.provide(NodeServices.layer)),
      );
      return {
        environmentId,
        projectId,
        provider: { start, steer, stop, origin, followup, routing: routedStart },
        index,
        resource: options.resource,
        inheritedResourceRootIgnored: true,
        layout,
        draftRetainedAcrossRemount: true,
        mutationsUsedAuthenticatedRpc: true,
        interactiveProviderActionsUsedHostUi: true,
        delegatedCompletionDidNotCreateAnotherChild: true,
        uncertainDelivery,
        policyApprovalVisibility: {
          continuationStatuses: terminalApprovals.map(({ status }) => status),
          routingProposalId: routingApproval.id,
        },
        durable,
      };
    },
    catch: (cause) => new FeatureCompositionSmokeError({ stage: "combined application", cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.gen(function* () {
        const threads = yield* Effect.forEach([ordinaryId, continuationId, routingId], (threadId) =>
          Effect.gen(function* () {
            const latest = yield* (
              threadId === routingId ? readRoutingProjection() : projection(threadId)
            ).pipe(
              Effect.timeout("5 seconds"),
              Effect.catchCause(() => Effect.succeed(observedProjections.get(threadId))),
            );
            const policyApprovals = yield* approvals(threadId).pipe(
              Effect.timeout("5 seconds"),
              Effect.catchCause(() => Effect.succeed([])),
            );
            return {
              threadId,
              runs: latest?.runs.map(({ id, status, activeAttemptId, userMessageId }) => ({
                id,
                status,
                activeAttemptId,
                userMessageId,
              })),
              messages: latest?.messages.map(({ id, role, runId, delegatedCompletion }) => ({
                id,
                role,
                runId,
                delegatedCompletion,
              })),
              subagents: latest?.subagents.map(({ id, status, completionDelivery }) => ({
                id,
                status,
                completionDelivery,
              })),
              notices: latest?.turnItems
                .filter((item) => item.type === "system_notice")
                .map((item) => ({
                  id: item.id,
                  runId: item.runId,
                  message: item.message,
                  approval: item.policyApproval,
                })),
              policyApprovals,
            };
          }),
        );
        yield* fs.writeFileString(
          path.join(options.artifactsDir, "composition-failure.json"),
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
    path.join(options.artifactsDir, "feature-composition.json"),
    yield* encodeEvidence(evidence),
  );
});

export const runFeatureCompositionSmoke = (options: CompositionSmokeOptions) =>
  Effect.runPromise(
    checkComposition(options).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

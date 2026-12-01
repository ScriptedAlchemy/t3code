import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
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
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import type { Page } from "playwright-core";

import { readFeatureCompositionSmokeEvidence } from "./featureCompositionSmokeEvidence.ts";
import { readFeatureIndexSmokeEvidence } from "./featureIndexSmokeEvidence.ts";

class FeatureCompositionSmokeError extends Schema.TaggedError<FeatureCompositionSmokeError>()(
  "FeatureCompositionSmokeError",
  { stage: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `${this.stage}: ${detail}`;
  }
}

const RuntimeState = Schema.fromJsonString(Schema.Struct({ origin: Schema.String }));
const decodeRuntimeState = Schema.decodeUnknownEffect(RuntimeState);
const FixtureEvidence = Schema.Struct({
  phase: Schema.Literals(["start", "steer"]),
  instanceId: Schema.String,
  sessionId: Schema.String,
  threadId: Schema.String,
  runId: Schema.String,
  providerTurnId: Schema.String,
  messageId: Schema.String,
  messageText: Schema.String,
  appContext: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      text: Schema.String,
      updatedAt: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeFixtureEvidence = Schema.decodeUnknownSync(Schema.fromJsonString(FixtureEvidence));
const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const EVIDENCE_PREFIX = "T3_FIXTURE_EVIDENCE:";
const POLICY_MARKER = "[Plugin context: t3/context-policy-fixture/policy/policy]";
const NOTE_MARKER = "[Plugin context: t3/context-notes-fixture/notes/note]";

const providerEvidence = (projection: OrchestrationV2ThreadProjection) =>
  projection.messages.flatMap((message) =>
    message.role === "assistant" && message.text.startsWith(EVIDENCE_PREFIX)
      ? [decodeFixtureEvidence(message.text.slice(EVIDENCE_PREFIX.length))]
      : [],
  );

const acquireClient = Effect.fn("FeatureCompositionSmoke.acquireClient")(function* (
  t3Home: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../../", import.meta.url));
  const { origin } = yield* decodeRuntimeState(
    yield* fs.readFileString(path.join(t3Home, "userdata/server-runtime.json")),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  const executable = yield* HostProcess.ExecutablePath;
  const issued = yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(
        executable,
        [
          "apps/server/src/bin.ts",
          "auth",
          "session",
          "issue",
          "--token-only",
          "--label",
          "packaged-composition-smoke",
          "--ttl",
          "15 minutes",
          "--base-dir",
          t3Home,
        ],
        {
          cwd: root,
          env: { PATH: environment.PATH, HOME: environment.HOME },
          extendEnv: false,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr)),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0)
      return yield* new FeatureCompositionSmokeError({
        stage: "issue temporary session",
        cause: stderr,
      });
    return stdout.trim();
  }).pipe(Effect.scoped);
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(issued),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
  );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});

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
  const client = yield* acquireClient(options.t3Home);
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
      NodeAssert.equal(firstApprovals.filter((item) => item.status === "pending").length, 1);
      await pendingApproval().scrollIntoViewIfNeeded();
      await screenshot("composition-continuation-pending.png");
      const firstNotice = beforeContinuation.turnItems.find(
        (item) =>
          item.type === "system_notice" && item.policyApproval?.id === firstApprovals[0]?.id,
      );
      NodeAssert.ok(firstNotice);
      options.onStep("keeping the same pending continuation visible under every activity setting");
      for (const visibility of ["Hide successful", "Hide all", "Zen"] as const) {
        await setVisibility(visibility, continuationId);
        await pendingApproval()
          .filter({ hasText: "Review the captured continuation decision." })
          .waitFor();
        NodeAssert.deepEqual(await run(approvals(continuationId)), firstApprovals);
        const remounted = await run(projection(continuationId));
        NodeAssert.equal(remounted.runs.length, 1);
        NodeAssert.ok(remounted.turnItems.some((item) => item.id === firstNotice.id));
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
      await pendingApproval().getByRole("button", { name: "Decline", exact: true }).click();
      await pendingApproval().waitFor({ state: "hidden" });
      const terminalApprovals = await run(approvals(continuationId));
      NodeAssert.deepEqual(terminalApprovals.map((item) => item.status).sort(), [
        "approved",
        "declined",
      ]);
      NodeAssert.equal((await run(projection(continuationId))).runs.length, 2);
      await setVisibility("Show all", continuationId);
      await page.getByRole("region", { name: "Declined", exact: true }).waitFor();
      await page.getByRole("region", { name: "Declined", exact: true }).scrollIntoViewIfNeeded();
      await screenshot("composition-continuation-bounded.png");

      options.onStep("approving routed child work through the host card");
      await open(routingId);
      await send("test-approval");
      await pendingApproval()
        .filter({ hasText: "Create a review child for this request." })
        .waitFor();
      const beforeRouting = await run(projection(routingId));
      NodeAssert.equal(beforeRouting.runs.length, 0);
      NodeAssert.equal(beforeRouting.messages.length, 0);
      NodeAssert.equal(beforeRouting.subagents.length, 0);
      const routingApprovals = await run(approvals(routingId));
      NodeAssert.equal(routingApprovals.length, 1);
      NodeAssert.equal(routingApprovals[0]?.status, "pending");
      await pendingApproval().scrollIntoViewIfNeeded();
      await screenshot("composition-routing-pending.png");
      options.onStep("remounting the pending routing proposal in Zen before approving it");
      await setVisibility("Zen", routingId);
      await pendingApproval()
        .filter({ hasText: "Create a review child for this request." })
        .waitFor();
      await open(ordinaryId);
      await open(routingId);
      await pendingApproval()
        .filter({ hasText: "Create a review child for this request." })
        .waitFor();
      NodeAssert.deepEqual(await run(approvals(routingId)), routingApprovals);
      const remountedRouting = await run(projection(routingId));
      NodeAssert.equal(remountedRouting.runs.length, 0);
      NodeAssert.equal(remountedRouting.messages.length, 0);
      NodeAssert.equal(remountedRouting.subagents.length, 0);
      await pendingApproval().scrollIntoViewIfNeeded();
      await screenshot("composition-routing-zen-pending.png");
      await pendingApproval().getByRole("button", { name: "Approve", exact: true }).click();
      const routed = await run(
        waitProjection(
          routingId,
          (value) =>
            value.subagents.some((item) => item.childThreadId !== null) &&
            providerEvidence(value).length > 0,
        ),
      );
      const routedStart = providerEvidence(routed)[0]!;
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
      await screenshot("composition-routing-approved.png");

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
            runId: routedStart.runId,
            messageId: routedStart.messageId,
            childThreadId,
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
        providerActionsUsedHostUi: true,
        policyApprovalVisibility: {
          settingsUsedHostUi: true,
          continuationModes: ["showAll", "hideSuccessful", "hideAll", "zen"],
          continuationResponsesInZen: ["approved", "declined"],
          routingModes: ["showAll", "zen"],
          routingRemountPreservedPendingProposal: true,
          routingResponseInZen: "approved",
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
            const latest = yield* projection(threadId).pipe(
              Effect.timeout("5 seconds"),
              Effect.catchCause(() => Effect.succeed(observedProjections.get(threadId))),
            );
            const policyApprovals = yield* approvals(threadId).pipe(
              Effect.timeout("5 seconds"),
              Effect.catchCause(() => Effect.succeed([])),
            );
            return {
              threadId,
              runs: latest?.runs.map(({ id, status, activeAttemptId }) => ({
                id,
                status,
                activeAttemptId,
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

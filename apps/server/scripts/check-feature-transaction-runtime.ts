#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  PluginCommandResult,
  PluginOperationResult,
  type PluginCommandInput,
} from "@t3tools/contracts/plugins";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import {
  transactionDomain,
  transactionFindMessage,
  transactionIdentity,
  transactionNoteRead,
  transactionSettledRead,
} from "@t3tools/plugin-thread-context/transaction-metadata";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- This check only calls the toolkit McpHttpServer registers.
import * as McpServer from "effect/ai/McpServer";
import * as Command from "effect/cli/Command";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import { featurePluginSmokeSelection } from "../../../scripts/feature-plugin-smoke-selection.ts";
import { readFeatureTransactionSmokeEvidence } from "../../../scripts/lib/featureTransactionSmokeEvidence.ts";
import { makeMessage, makeThread, messageUpdatedEvent } from "../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../src/orchestration-v2/runtimeLayer.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ContextCoordinator from "../src/plugins/ContextCoordinator.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import * as ProjectPluginData from "../src/plugins/ProjectPluginData.ts";
import * as NativeInputAccess from "../src/plugins/NativeInputAccess.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as FeatureProviders from "../src/textGeneration/FeatureProviders.ts";
import * as TextGenerators from "../src/textGeneration/TextGenerators.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";

class DomainProofError extends Schema.TaggedError<
  DomainProofError,
  { readonly brand: unique symbol }
>()("DomainProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = <A>(stage: string, check: () => A) =>
  Effect.try({
    try: check,
    catch: (cause) => new DomainProofError({ stage, cause }),
  });

const environmentId = EnvironmentId.make("domain-proof-environment");
const projectId = ProjectId.make("domain-proof-project");
const threadId = ThreadId.make("domain-proof-thread");
const companionId = ThreadId.make("domain-proof-companion");
const scope = { environmentId, projectId, threadId };
const identity = {
  pluginId: transactionIdentity.pluginId,
  domainId: transactionDomain.localId,
  scope,
};
const principal = {
  sessionId: "domain-proof-session",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");

const createProject = Effect.fn("createProject")(function* (projectId: ProjectId) {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make(`create-${projectId}`);
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make(`created-${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(now),
      type: "project.created",
      payload: {
        projectId,
        title: "Transaction proof",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  yield* createProject(projectId);
  yield* sink.write({
    events: [threadId, companionId].map((id) => ({
      id: EventId.make(`created-${id}`),
      type: "thread.created" as const,
      threadId: id,
      occurredAt: now,
      payload: makeThread(id, now, {
        projectId,
        title: "Transaction proof",
        runtimeMode: "approval-required",
      }),
    })),
  });
});

const request = (id: string, generation: string | null): PluginCommandInput => ({
  ...identity,
  ...transactionIdentity,
  generation,
  commandName: "record",
  commandVersion: "1",
  commandId: CommandId.make(id),
  requestId: `request-${id}`,
  input: {},
});

function runtimeLayer(filename: string, selection: FeaturePluginSelection) {
  const host = EffectWorker.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        EffectOutbox.layer,
        ContextCoordinator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectExecutorV2)({}),
        FeatureHostLayers.layerTasks.pipe(
          Layer.provideMerge(RuntimeLayer.layerEventSink),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(FeatureProviders.FeatureProviders)({}),
              Layer.mock(TextGenerators.TextGenerators)({}),
              ServerSettings.layerTest(),
            ),
          ),
        ),
      ),
    ),
    Layer.provideMerge(FeatureHostLayers.layerProjects),
    Layer.provideMerge(FeatureHostLayers.layerEvents),
    Layer.provide(NativeInputAccess.layerTest(undefined)),
  );
  return FeatureRuntime.layerFromSelection(selection).pipe(
    Layer.provideMerge(host),
    Layer.provideMerge(
      Layer.mergeAll(FeatureStateStore.layer, ProjectStore.layer, ProjectionStore.layer),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(ServerConfig.layerTest("/fixture", { prefix: "transaction-proof-" })),
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
    Layer.provide(NodeCrypto.layer),
  );
}

const decodeSettled = Schema.decodeUnknownEffect(transactionSettledRead.output);
const readSettled = Effect.fn("readSettled")(function* (from: ThreadId) {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  const plugin = runtime.catalog.find((entry) => entry.pluginId === identity.pluginId);
  const result = yield* runtime.invoke(
    {
      ...transactionIdentity,
      generation: plugin?.generation ?? "missing",
      operationId: transactionSettledRead.localId,
      operationVersion: transactionSettledRead.version,
      requestId: "read-settled",
      scope: { ...scope, threadId: from },
      input: {},
    },
    { ...principal, scopes: [AuthOrchestrationReadScope] },
  );
  return yield* decodeSettled(result.value);
});

const checkTransaction = Effect.fn("checkTransaction")(function* (
  selection: FeaturePluginSelection,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "transaction-" });
  const filename = path.join(directory, "statev2.sqlite");
  const enabled = () => Layer.fresh(runtimeLayer(filename, selection));

  const interrupted = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const domain = yield* DomainCommit.DomainCommit;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const tasks = yield* TaskRegistry.TaskRegistry;
    const generation = yield* assert("activate both releases", () => {
      NodeAssert.deepEqual(
        runtime.catalog.map((entry) => entry.available),
        [true, true],
      );
      const transaction = runtime.catalog.find((entry) => entry.pluginId === identity.pluginId);
      NodeAssert.ok(transaction?.generation);
      return transaction.generation;
    });
    yield* seed;
    const read = yield* runtime.invoke(
      {
        ...transactionIdentity,
        generation,
        operationId: "context",
        operationVersion: "1",
        requestId: "transaction-read",
        scope,
        input: {},
      },
      principal,
    );
    const first = request("first", generation);
    const accepted = yield* domain.execute(first, principal);
    const retry = yield* domain.execute({ ...first, requestId: "confirm-first" }, principal);
    const conflict = yield* Effect.result(
      domain.execute({ ...first, input: { targetThreadId: companionId } }, principal),
    );
    const stolen = yield* Effect.result(
      domain.execute(first, { ...principal, sessionId: "other" }),
    );
    const forbidden = yield* Effect.result(
      domain.execute(first, { ...principal, scopes: [AuthOrchestrationReadScope] }),
    );
    const queued = yield* outbox.listByCommandId(first.commandId);
    yield* assert("command and receipt", () => {
      NodeAssert.deepEqual(read.value, { threadTitle: "Transaction proof" });
      NodeAssert.deepEqual(accepted.value, { count: 1 });
      NodeAssert.equal(accepted.replayed, false);
      NodeAssert.deepEqual(retry, { ...accepted, requestId: "confirm-first", replayed: true });
      NodeAssert.equal(Result.isFailure(conflict) && conflict.failure.code, "command-conflict");
      NodeAssert.equal(Result.isFailure(stolen) && stolen.failure.code, "command-conflict");
      NodeAssert.equal(Result.isFailure(forbidden) && forbidden.failure.code, "forbidden");
      NodeAssert.deepEqual(
        queued.map((row) => row.status),
        ["pending"],
      );
    });
    const worked = yield* worker.runOnce();
    yield* assert("first-attempt settlement", () => {
      NodeAssert.equal(worked, true);
      const proof = readFeatureTransactionSmokeEvidence(
        filename,
        identity.pluginId,
        identity.domainId,
      );
      NodeAssert.equal(proof.aggregate.thread_id, threadId);
    });
    const settledTask = queued[0]!.id;
    yield* Console.log(
      "Both releases loaded. One command and task produced two notices, receipts and events at revision 2 on attempt 1.",
    );

    const second = yield* domain.execute(request("second", generation), principal);
    const third = { ...request("third", generation), input: { targetThreadId: companionId } };
    yield* domain.execute(third, principal);
    const cancelled = yield* outbox.listByCommandId(second.commandId);
    const snapshot = yield* domain.snapshot(identity);
    const claim = yield* outbox.claimNext({
      workerId: "lost-worker",
      pluginTasks: tasks.available(),
    });
    return yield* assert("superseded and interrupted work", () => {
      NodeAssert.deepEqual(
        cancelled.map((row) => row.status),
        ["cancelled"],
      );
      NodeAssert.deepEqual(snapshot.relations, [
        { localId: "companion", targetThreadId: companionId },
      ]);
      NodeAssert.ok(Option.isSome(claim));
      NodeAssert.equal(claim.value.commandId, third.commandId);
      NodeAssert.equal(claim.value.attemptCount, 1);
      return { id: claim.value.id, command: third, settledTask };
    });
  }).pipe(Effect.provide(enabled()), Effect.scoped);

  yield* Effect.gen(function* () {
    const domain = yield* DomainCommit.DomainCommit;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* outbox.reconcileAfterProcessLoss;
    const replay = yield* domain.execute(
      { ...interrupted.command, generation: null, requestId: "confirm-third" },
      principal,
    );
    const missing = yield* Effect.result(domain.execute(request("missing", null), principal));
    const worked = yield* worker.runOnce();
    const row = yield* outbox.get(interrupted.id);
    yield* assert("reopen without plugin", () => {
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.deepEqual(replay.value, { count: 3 });
      NodeAssert.equal(Result.isFailure(missing) && missing.failure.code, "unavailable");
      NodeAssert.equal(worked, false);
      NodeAssert.ok(Option.isSome(row));
      NodeAssert.equal(row.value.status, "pending");
      NodeAssert.equal(row.value.attemptCount, 1);
    });
  }).pipe(Effect.provide(runtimeLayer(filename, { format: 1, plugins: [] })), Effect.scoped);

  yield* Effect.gen(function* () {
    const domain = yield* DomainCommit.DomainCommit;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const first = {
      key: interrupted.settledTask,
      schemaVersion: 1,
      value: { count: 1, threadId },
    };
    const reopened = yield* readSettled(companionId);
    yield* assert("sibling reads the task's record after reopening", () => {
      NodeAssert.deepEqual(reopened, { revision: 1, records: [first] });
    });
    const worked = yield* worker.runOnce();
    const settled = yield* readSettled(companionId);
    const row = yield* outbox.get(interrupted.id);
    const snapshot = yield* domain.snapshot(identity);
    const journal = yield* domain.readCommitted(identity);
    yield* assert("restored task", () => {
      NodeAssert.equal(settled.revision, 2);
      NodeAssert.deepEqual(
        settled.records.toSorted((a, b) =>
          a.key === first.key ? -1 : b.key === first.key ? 1 : 0,
        ),
        [first, { key: interrupted.id, schemaVersion: 1, value: { count: 3, threadId } }],
      );
      NodeAssert.equal(worked, true);
      NodeAssert.ok(Option.isSome(row));
      NodeAssert.equal(row.value.status, "succeeded");
      NodeAssert.equal(row.value.attemptCount, 2);
      NodeAssert.deepEqual(snapshot.state, { count: 3, completed: 2 });
      NodeAssert.equal(snapshot.revision, 5);
      NodeAssert.equal(journal.length, 5);
      NodeAssert.deepEqual(journal.at(-1)?.event.payload, {
        count: 3,
        phase: "completed",
        taskId: interrupted.id,
      });
    });
  }).pipe(Effect.provide(enabled()), Effect.scoped);
  yield* Console.log(
    "The receipt replayed without plugin code. Restoring the release resumed the interrupted task once.",
  );
  yield* Console.log(
    "A sibling thread read the project record a leased task had saved before the host reopened.",
  );
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "transaction-proof", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "transaction-proof", version: "1" },
  },
  getClient: Effect.die("Unexpected client request"),
});
const decodeNote = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      requestId: PluginOperationResult.fields.requestId,
      value: transactionNoteRead.output,
    }),
  ),
);
const decodeSaved = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginCommandResult));
const decodeRefusal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String })),
);

/** Calls the emitted plugin's tools through T3's registered MCP toolkit and access checks. */
const serveNoteTools = Effect.fn("serveNoteTools")(function* () {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  const domain = yield* DomainCommit.DomainCommit;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const mcp = yield* Layer.build(
    McpHttpServer.layerFeatureToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => projection.getThreadShell(id).pipe(Effect.orDie),
        }),
      ),
    ),
  );
  const server = Context.get(mcp, McpServer.McpServer);
  const call = Effect.fn("callNoteTool")(function* (
    access: "read-only" | "approval-required",
    localId: "read-note" | "remember" | "project-note" | "save-note" | "forget-note",
    args: Readonly<Record<string, unknown>>,
  ) {
    const name = yield* assert(`find ${localId}`, () => {
      const tool = runtime.tools.find(
        (entry) => entry.pluginId === identity.pluginId && entry.declaration.localId === localId,
      );
      NodeAssert.ok(tool);
      return tool.name;
    });
    const result = yield* server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId,
        capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
        issuedAt: 0,
        requestNamespace: "transaction-proof",
        thread: undefined,
        client: { sessionId: "transaction-proof-client", label: "Transaction proof", access },
      }),
    );
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return { failed: result.isError === true, text };
  });
  return {
    readFrom: Effect.fn("readNoteFrom")(function* (from: ThreadId) {
      const { text } = yield* call("read-only", "read-note", { threadId: from, input: {} });
      return (yield* decodeNote(text)).value;
    }),
    save: Effect.fn("saveNote")(function* (args: Readonly<Record<string, unknown>>) {
      const { text } = yield* call("approval-required", "remember", { threadId, ...args });
      return yield* decodeSaved(text);
    }),
    refuse: Effect.fn("refuseNote")(function* (
      access: "read-only" | "approval-required",
      args: Readonly<Record<string, unknown>>,
    ) {
      const { failed, text } = yield* call(access, "remember", { threadId, ...args });
      yield* assert("the note tool refused the call", () => NodeAssert.equal(failed, true, text));
      return (yield* decodeRefusal(text)).code;
    }),
    call,
    revision: domain.snapshot(identity).pipe(Effect.map((snapshot) => snapshot.revision)),
  };
});

const checkCommandTool = Effect.fn("checkCommandTool")(function* (
  selection: FeaturePluginSelection,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "transaction-tool-" });
  const filename = path.join(directory, "statev2.sqlite");
  const host = () => Layer.fresh(runtimeLayer(filename, selection));
  const first = {
    commandId: "save-first-note",
    expectedRevision: 0,
    input: { note: "Use project conventions.", projectRevision: 0 },
  };

  yield* Effect.gen(function* () {
    yield* seed;
    const tools = yield* serveNoteTools();
    const denied = yield* tools.refuse("read-only", first);
    const before = yield* tools.readFrom(companionId);
    const untouched = yield* tools.revision;
    const saved = yield* tools.save(first);
    // Each stale call is current in the other revision, so only the named check can refuse it.
    const staleThread = yield* tools.refuse("approval-required", {
      commandId: "stale-thread",
      expectedRevision: 0,
      input: { note: "Stale thread revision.", projectRevision: 1 },
    });
    const staleProject = yield* tools.refuse("approval-required", {
      commandId: "stale-project",
      expectedRevision: 1,
      input: { note: "Stale project revision.", projectRevision: 0 },
    });
    const shared = yield* tools.readFrom(companionId);
    const revision = yield* tools.revision;
    yield* assert("command tool access and revisions", () => {
      NodeAssert.equal(denied, "capability_denied");
      NodeAssert.deepEqual(before, { revision: 0, note: null });
      NodeAssert.equal(untouched, 0);
      NodeAssert.equal(saved.commandId, first.commandId);
      NodeAssert.equal(saved.replayed, false);
      NodeAssert.equal(saved.revision, 1);
      NodeAssert.deepEqual(saved.value, { saved: true });
      NodeAssert.equal(staleThread, "conflict");
      NodeAssert.equal(staleProject, "conflict");
      NodeAssert.deepEqual(shared, { revision: 1, note: first.input.note });
      NodeAssert.equal(revision, 1);
    });
  }).pipe(Effect.provide(host()), Effect.scoped);

  yield* Effect.gen(function* () {
    const tools = yield* serveNoteTools();
    const reopened = yield* tools.readFrom(companionId);
    const second = yield* tools.save({
      commandId: "save-second-note",
      expectedRevision: 1,
      input: { note: "Prefer small changes.", projectRevision: 1 },
    });
    // Rerunning the first command now would conflict or restore its note. Its receipt does neither.
    const replay = yield* tools.save(first);
    const latest = yield* tools.readFrom(companionId);
    const revision = yield* tools.revision;
    yield* assert("command tool replay after reopening", () => {
      NodeAssert.deepEqual(reopened, { revision: 1, note: first.input.note });
      NodeAssert.equal(second.replayed, false);
      NodeAssert.equal(second.revision, 2);
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.equal(replay.commandId, first.commandId);
      NodeAssert.equal(replay.revision, 1);
      NodeAssert.deepEqual(replay.value, { saved: true });
      NodeAssert.deepEqual(latest, { revision: 2, note: "Prefer small changes." });
      NodeAssert.equal(revision, 2);
    });
  }).pipe(Effect.provide(host()), Effect.scoped);
  yield* Console.log(
    "The MCP command tool refused read-only and stale calls, shared one note across threads, and replayed its receipt after the host reopened.",
  );
});

const checkProjectCommand = Effect.fn("checkProjectCommand")(function* (
  selection: FeaturePluginSelection,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "transaction-project-" });
  const filename = path.join(directory, "statev2.sqlite");
  const host = (chosen = selection) => Layer.fresh(runtimeLayer(filename, chosen));
  const otherProjectId = ProjectId.make("domain-proof-other-project");
  const page = { sessionId: "project-page", scopes: principal.scopes };
  const save = (
    id: string,
    note: string,
    projectRevision: number,
    generation: string | null,
  ): PluginCommandInput => ({
    ...transactionIdentity,
    generation,
    domainId: transactionDomain.localId,
    commandName: "save-note",
    commandVersion: "1",
    commandId: CommandId.make(id),
    requestId: `request-${id}`,
    scope: { type: "project", environmentId, projectId },
    input: { note, projectRevision },
  });
  const code = <A, E extends { readonly code: string }, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.flip,
      Effect.map((error) => error.code),
    );
  const generationOf = Effect.map(FeatureRuntime.FeatureRuntime, (runtime) => {
    const plugin = runtime.catalog.find((entry) => entry.pluginId === transactionIdentity.pluginId);
    NodeAssert.ok(plugin?.generation);
    return plugin.generation;
  });
  const toolArgs = (projectRevision: number, project?: ProjectId) => ({
    ...(project && { projectId: project }),
    commandId: `outside-${projectRevision}`,
    input: { note: "Saved by an outside client.", projectRevision },
  });

  yield* Effect.gen(function* () {
    const domain = yield* DomainCommit.DomainCommit;
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const sink = yield* EventSink.EventSinkV2;
    // No thread exists yet: a project page saves into an empty project.
    yield* createProject(projectId);
    yield* createProject(otherProjectId);
    const generation = yield* generationOf;
    const first = save("page-first", "Saved from the project page.", 0, generation);
    const saved = yield* domain.execute(first, page);
    const retried = yield* domain.execute(first, page);
    const refusals = yield* Effect.all({
      stale: code(domain.execute(save("page-stale", "Stale.", 0, generation), page)),
      noScope: code(domain.execute(first, { ...page, scopes: [AuthOrchestrationReadScope] })),
      stolen: code(domain.execute(first, { ...page, sessionId: "another-session" })),
      unknownProject: code(
        domain.execute(
          {
            ...save("page-unknown", "Lost.", 0, generation),
            scope: {
              type: "project",
              environmentId,
              projectId: ProjectId.make("missing-project"),
            },
          },
          page,
        ),
      ),
      threadCommand: code(
        domain.execute(
          { ...save("page-thread", "Lost.", 0, generation), commandName: "remember" },
          page,
        ),
      ),
    });
    yield* assert("a project page saves once and is refused elsewhere", () => {
      NodeAssert.deepEqual(saved.value, { saved: true });
      NodeAssert.equal(saved.revision, 0);
      NodeAssert.deepEqual([saved.replayed, retried.replayed], [false, true]);
      NodeAssert.deepEqual(refusals, {
        stale: "conflict",
        noScope: "forbidden",
        stolen: "command-conflict",
        unknownProject: "invalid-scope",
        threadCommand: "invalid-scope",
      });
    });

    const tools = yield* serveNoteTools();
    const args = toolArgs(1, projectId);
    const readOnly = yield* tools.call("read-only", "save-note", args);
    const unnamed = yield* tools.call("approval-required", "save-note", toolArgs(1));
    const outside = yield* tools.call("approval-required", "save-note", args);
    const note = yield* tools.call("read-only", "project-note", { projectId, input: {} });
    const elsewhere = yield* tools.call("read-only", "project-note", {
      projectId: otherProjectId,
      input: {},
    });
    const refused = yield* Effect.forEach([readOnly, unnamed], ({ text }) => decodeRefusal(text));
    const read = yield* decodeNote(note.text);
    const other = yield* decodeNote(elsewhere.text);
    yield* assert("an outside client saves without a thread", () => {
      NodeAssert.deepEqual(
        refused.map((entry) => entry.code),
        ["capability_denied", "invalid_request"],
      );
      NodeAssert.equal(outside.failed, false, outside.text);
      NodeAssert.deepEqual(read.value, { revision: 2, note: "Saved by an outside client." });
      NodeAssert.deepEqual(other.value, { revision: 0, note: null });
    });

    // An unwritten project has nothing to forget, and the plugin can say so.
    const forget = (commandId: string, project: ProjectId) =>
      tools.call("approval-required", "forget-note", { projectId: project, commandId, input: {} });
    const nothing = yield* forget("forget-nothing", otherProjectId);
    const forgotten = yield* forget("forget-note", projectId);
    const emptied = yield* tools.call("read-only", "project-note", { projectId, input: {} });
    const again = yield* forget("forget-again", projectId);
    const afterwards = yield* decodeNote(emptied.text);
    yield* domain.execute(save("page-restore", "Saved by an outside client.", 3, generation), page);
    yield* assert("a caller below full access forgets the note", () => {
      NodeAssert.match(nothing.text, /There is no note to forget\./);
      NodeAssert.equal(forgotten.failed, false, forgotten.text);
      NodeAssert.deepEqual(afterwards.value, { revision: 3, note: null });
      NodeAssert.match(again.text, /There is no note to forget\./);
    });

    const foreignThread = ThreadId.make("domain-proof-foreign");
    yield* sink.write({
      events: [
        ...[
          makeThread(threadId, now, { projectId }),
          makeThread(foreignThread, now, { projectId: otherProjectId }),
        ].map((payload) => ({
          id: EventId.make(`created-${payload.id}`),
          type: "thread.created" as const,
          threadId: payload.id,
          occurredAt: now,
          payload,
        })),
        messageUpdatedEvent(
          "project-message",
          makeMessage(threadId, MessageId.make("cited-message"), now, {
            role: "user",
            text: "Deploys go out on Fridays.",
          }),
        ),
      ],
    });
    const find = (from: ThreadId, scopes = principal.scopes) =>
      runtime.invoke(
        {
          ...transactionIdentity,
          generation,
          operationId: transactionFindMessage.localId,
          operationVersion: transactionFindMessage.version,
          requestId: "find-message",
          scope: { type: "project", environmentId, projectId },
          input: { threadId: from, text: "Fridays" },
        },
        { ...principal, scopes },
      );
    const found = yield* find(threadId);
    const foreign = yield* code(find(foreignThread));
    const unscoped = yield* code(find(threadId, []));
    yield* assert("a project operation reads its own threads only", () => {
      NodeAssert.deepEqual(found.value, { messageId: "cited-message" });
      NodeAssert.equal(foreign, "invalid-scope");
      NodeAssert.equal(unscoped, "forbidden");
    });
  }).pipe(Effect.provide(host()), Effect.scoped);

  const disabled = {
    ...selection,
    plugins: selection.plugins.map((plugin) => ({ ...plugin, enabled: false })),
  };
  yield* Effect.gen(function* () {
    const domain = yield* DomainCommit.DomainCommit;
    const refused = yield* code(
      domain.execute(save("page-disabled", "Disabled.", 2, "stopped"), page),
    );
    const replay = yield* domain.execute(
      save("page-first", "Saved from the project page.", 0, null),
      page,
    );
    yield* assert("a disabled plugin saves nothing", () => {
      NodeAssert.equal(refused, "unavailable");
      NodeAssert.equal(replay.replayed, true);
    });
  }).pipe(Effect.provide(host(disabled)), Effect.scoped);

  yield* Effect.gen(function* () {
    const domain = yield* DomainCommit.DomainCommit;
    const generation = yield* generationOf;
    const tools = yield* serveNoteTools();
    const note = yield* tools.call("read-only", "project-note", { projectId, input: {} });
    const reopened = yield* decodeNote(note.text);
    const sql = yield* SqlClient.SqlClient;
    const rows = () =>
      sql<{ readonly n: number }>`SELECT
        (SELECT COUNT(*) FROM plugin_project_records) +
        (SELECT COUNT(*) FROM plugin_project_commits) +
        (SELECT COUNT(*) FROM plugin_domain_commands) AS n`.pipe(Effect.map(([row]) => row!.n));
    const kept = yield* rows();
    yield* sql`UPDATE projection_projects SET deleted_at = ${DateTime.formatIso(now)}
      WHERE project_id = ${projectId}`;
    const refused = yield* code(
      domain.execute(save("page-deleted", "Too late.", 2, generation), page),
    );
    yield* ProjectPluginData.purgeDeletedProjects(projectId);
    const left = yield* rows();
    yield* assert("deleting the project removes its records and receipts", () => {
      NodeAssert.deepEqual(reopened.value, { revision: 4, note: "Saved by an outside client." });
      NodeAssert.equal(kept, 9);
      NodeAssert.equal(refused, "invalid-scope");
      NodeAssert.equal(left, 0);
    });
  }).pipe(Effect.provide(host()), Effect.scoped);
  yield* Console.log(
    "A project page and an outside client saved one project note without a thread. Wrong projects, missing scopes and a disabled plugin were refused, and deleting the project removed its data.",
  );
});

const checkRuntime = Effect.gen(function* () {
  const artifact = yield* acquireThreadContextArtifacts(0);
  const selection = featurePluginSmokeSelection(artifact.entry, { transaction: true });
  yield* checkTransaction(selection);
  yield* checkCommandTool(selection);
  yield* checkProjectCommand(selection);
});

if (import.meta.main) {
  const command = Command.make("check-feature-transaction-runtime", {}, () => checkRuntime);
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

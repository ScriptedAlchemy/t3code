import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { requestIdentity } from "./requestIdentity.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const projectId = ProjectId.make("project:request-key");
const at = "2026-12-23T00:00:00.000Z";
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Runs here never reach a provider"),
};
const makeLayer = () => {
  const database = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "request-key",
        prefix: "t3-request-key-",
        manualScheduling: true,
        databaseLayer: database,
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
        providerRegistry: ProviderRegistryMock.layer([
          {
            instanceId,
            driver: adapter.driver,
            enabled: true,
            installed: true,
            version: "test",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: at,
            models: [],
            slashCommands: [],
            skills: [],
          },
        ]),
      }),
    ),
    Layer.provideMerge(database),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "request-key-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "request-key-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const scopeBase = {
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 0,
};
/** A standalone MCP client, whose session ID its owner's UI can list. */
const client = {
  ...scopeBase,
  requestNamespace: "client:listed",
  thread: undefined,
  client: { sessionId: "listed", label: "Client", access: "full-access", linked: false },
} satisfies McpInvocationContext.McpInvocationScope;
const callerId = ThreadId.make("thread:caller");
/** A T3 thread's agent, as `McpSessionRegistry.issue` scopes each of its provider sessions. */
const threadAgent = (providerSessionId: string): McpInvocationContext.McpInvocationScope => ({
  ...scopeBase,
  requestNamespace: providerSessionId,
  thread: { threadId: callerId, providerSessionId, providerInstanceId: instanceId },
  client: undefined,
});

const setup = Effect.fn("setup")(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const server = yield* McpServer.McpServer;
  const sql = yield* SqlClient.SqlClient;
  const threadId = ThreadId.make("thread:target");
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("seed:project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Request keys",
      workspaceRoot: "/request-keys",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const createByUser = (
    id: string,
    commandId: string,
    initialMessage?: { readonly messageId: MessageId; readonly text: string },
  ) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make(id),
      projectId,
      title: "Before",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      ...(initialMessage === undefined
        ? {}
        : { initialMessage: { ...initialMessage, attachments: [] } }),
    });
  let sends = 0;
  const userSend = (
    text: string,
    ids: { readonly commandId?: string; readonly messageId?: string; readonly to?: ThreadId } = {},
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(ids.commandId ?? `user:${++sends}`),
      threadId: ids.to ?? threadId,
      messageId: MessageId.make(ids.messageId ?? `user-message:${++sends}`),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  yield* createByUser(threadId, "create:target");
  // An agent may act on another thread only while its own run is active.
  yield* createByUser(callerId, "create:caller");
  yield* userSend("Caller work", { to: callerId });

  const call = (
    tool: string,
    args: Record<string, unknown>,
    scope: McpInvocationContext.McpInvocationScope = client,
  ) =>
    server
      .callTool({
        name: tool,
        arguments: {
          ...(tool === "t3_thread_launch"
            ? { projectId, title: "Launched", modelSelection }
            : tool.startsWith("t3_thread_")
              ? { threadId }
              : {}),
          clientRequestId: "key",
          ...args,
        },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        Effect.map((result) => ({
          failed: result.isError === true,
          text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
          value: (result.structuredContent ?? {}) as Record<string, unknown>,
        })),
      );
  /** A UI session's own command, under the ID a client's tool will derive for `operation`. */
  const uiRename = (operation: string, id: ThreadId = threadId) =>
    orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`command:mcp:client%3Alisted:${operation}:key`),
      threadId: id,
      title: "From the UI",
    });
  const textsOf = (id: ThreadId) =>
    orchestrator
      .getThreadProjection(id)
      .pipe(Effect.map(({ messages }) => messages.map((message) => message.text)));
  /** Leaves what `ProjectionMaintenance` keeps of a thread: its creation and its newest event. */
  const forget = (id: ThreadId = threadId) =>
    uiRename(`unrelated:${id}`, id).pipe(
      Effect.andThen(
        sql`DELETE FROM orchestration_events
          WHERE stream_id = ${id} AND event_type <> 'thread.created' AND sequence < (
            SELECT MAX(sequence) FROM orchestration_events WHERE stream_id = ${id}
          )`,
      ),
    );
  return {
    orchestrator,
    threadId,
    call,
    createByUser,
    userSend,
    uiRename,
    forget,
    textsOf,
    state: orchestrator.getThreadProjection(threadId),
  };
});

type Outcome = { readonly failed: boolean; readonly text: string };
const refused = (result: Outcome, why: RegExp) => {
  assert.isTrue(result.failed, result.text);
  assert.match(result.text, why);
};
const accepted = (result: Outcome) => assert.isFalse(result.failed, result.text);
const different = /invalid_request.*already used for a different request.*Use a new key/;
const unknown = /invalid_request.*cannot confirm.*use a new key/;

describe("an agent's request key", () => {
  it.effect.each(["client", "thread"] as const)(
    "a %s's second message under a used key is refused, and the first one replays",
    (kind) =>
      Effect.gen(function* () {
        const { call, threadId, textsOf } = yield* setup();
        const scope = kind === "client" ? client : threadAgent("session-1");
        const first = yield* call("t3_thread_send", { message: "First" }, scope);
        accepted(first);
        refused(yield* call("t3_thread_send", { message: "Second" }, scope), different);
        refused(
          yield* call("t3_thread_send", { message: "First", freshContext: true }, scope),
          different,
        );
        const retry = yield* call("t3_thread_send", { message: "First" }, scope);
        assert.deepEqual(retry.value, first.value);
        yield* call("t3_thread_interrupt", { clientRequestId: "end the run" }, scope);
        const late = yield* call("t3_thread_send", { message: "First" }, scope);
        assert.deepEqual(late.value, { ...first.value, status: "interrupted" });
        assert.deepEqual(yield* textsOf(threadId), ["First"]);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each(["message", "same text", "rename"] as const)(
    "a send never answers with another caller's %s under its IDs",
    (taken) =>
      Effect.gen(function* () {
        const { call, threadId, userSend, uiRename, textsOf } = yield* setup();
        const text = taken === "same text" ? "From the agent" : "From the UI";
        yield* taken === "rename"
          ? uiRename("thread-send")
          : userSend(text, {
              commandId: "command:mcp:client%3Alisted:thread-send:key",
              messageId:
                taken === "same text"
                  ? "from-the-ui"
                  : "message:mcp:client%3Alisted:thread-send:key",
            });
        refused(yield* call("t3_thread_send", { message: "From the agent" }), different);
        assert.deepEqual(yield* textsOf(threadId), taken === "rename" ? [] : [text]);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a queued send replays through an edit and a cancel, or says it cannot tell", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, call, userSend, forget, state, textsOf } = yield* setup();
      yield* userSend("Working");
      const queue = (key: string) =>
        call("t3_thread_send", { message: key, mode: "queue", clientRequestId: key });
      const edit = (runId: unknown) =>
        orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`edit:${String(runId)}`),
          threadId,
          runId: runId as never,
          text: "Edited",
        });
      const known = yield* queue("known");
      assert.equal(known.value.delivery, "queued", known.text);
      yield* edit(known.value.runId);
      assert.deepEqual((yield* queue("known")).value, known.value);
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel"),
        threadId,
        runId: known.value.runId as never,
      });
      const cancelled = yield* queue("known");
      accepted(cancelled);
      assert.deepEqual(cancelled.value, { ...known.value, status: "cancelled" });

      const forgotten = yield* queue("forgotten");
      yield* forget();
      // Unchanged, the stored message alone proves the retry. Edited, nothing does.
      assert.deepInclude((yield* queue("forgotten")).value, { runId: forgotten.value.runId });
      yield* edit(forgotten.value.runId);
      yield* forget();
      refused(yield* queue("forgotten"), unknown);
      assert.lengthOf((yield* state).runs, 3);
      assert.deepEqual(yield* textsOf(threadId), ["Working", "Edited", "Edited"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each([
    ["thread-interrupt", {}],
    ["thread-stop", { stop: true }],
  ] as const)("%s is refused when its ID was used for something else", ([operation, args]) =>
    Effect.gen(function* () {
      const { call, userSend, uiRename, state } = yield* setup();
      yield* uiRename(operation);
      // An idle thread has no run to interrupt, but a stop also holds its queue and delegated work.
      const idle = yield* call("t3_thread_interrupt", args);
      if (operation === "thread-stop") refused(idle, different);
      else assert.equal(idle.value.status, "no_active_run", idle.text);
      yield* userSend("Working");
      refused(yield* call("t3_thread_interrupt", args), different);
      assert.equal((yield* state).runs[0]!.status, "starting");
      const fresh = yield* call("t3_thread_interrupt", { ...args, clientRequestId: "new" });
      assert.equal(fresh.value.status, "interrupt_requested", fresh.text);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each([{}, { stop: true }])(
    "a repeated interrupt %j answers for the run it reached, not one started since",
    (args) =>
      Effect.gen(function* () {
        const { call, userSend, forget, state } = yield* setup();
        yield* userSend("Working");
        const first = yield* call("t3_thread_interrupt", args);
        assert.equal(first.value.status, "interrupt_requested", first.text);
        yield* userSend("Working again");
        const later = (yield* state).runs.find((run) => run.id !== first.value.runId)!;
        const repeated = yield* call("t3_thread_interrupt", args);
        assert.deepInclude(repeated.value, {
          runId: first.value.runId,
          status: "interrupt_requested",
        });
        if (!("stop" in args))
          refused(yield* call("t3_thread_interrupt", { runId: later.id }), different);
        yield* forget();
        refused(yield* call("t3_thread_interrupt", args), unknown);
        assert.equal((yield* state).runs.find((run) => run.id === later.id)!.status, "starting");
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a repeated stop never calls a run started since inactive", () =>
    Effect.gen(function* () {
      const { call, userSend, state } = yield* setup();
      const stop = call("t3_thread_interrupt", { stop: true });
      const idle = yield* stop;
      assert.equal(idle.value.status, "no_active_run", idle.text);
      assert.deepEqual((yield* stop).value, idle.value);
      yield* userSend("Working");
      refused(yield* stop, unknown);
      assert.equal((yield* state).runs[0]!.status, "starting");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a second title under a used key is refused, and the first replays after another", () =>
    Effect.gen(function* () {
      const { call, uiRename, state } = yield* setup();
      const rename = (title: string) => call("t3_thread_update", { action: "rename", title });
      assert.equal((yield* rename("First")).value.title, "First");
      refused(yield* rename("Second"), different);
      yield* uiRename("unrelated");
      assert.equal((yield* rename("First")).value.title, "First");
      assert.equal((yield* state).thread.title, "From the UI");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each(["client", "thread", "linked"] as const)(
    "a %s's launch key starts one thread for one message, even once its events are gone",
    (kind) =>
      Effect.gen(function* () {
        const { orchestrator, call, forget, textsOf } = yield* setup();
        const scope =
          kind === "client"
            ? client
            : kind === "thread"
              ? threadAgent("session-1")
              : { ...client, client: { ...client.client, linked: true } };
        const launch = (args: Record<string, unknown>) => call("t3_thread_launch", args, scope);
        const first = yield* launch({ message: "First" });
        accepted(first);
        const launched = ThreadId.make(first.value.threadId as string);
        refused(yield* launch({ message: "Second" }), different);
        refused(yield* launch({}), different);
        assert.equal((yield* launch({ message: "First" })).value.runId, first.value.runId);
        yield* forget(launched);
        const late = yield* launch({ message: "First" });
        accepted(late);
        assert.equal(late.value.runId, first.value.runId);
        refused(yield* launch({ message: "Second" }), unknown);
        assert.deepEqual(yield* textsOf(launched), ["First"]);
        assert.lengthOf((yield* orchestrator.getThreadProjection(launched)).runs, 1);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a launch never answers with a thread someone else created under its ID", () =>
    Effect.gen(function* () {
      const { call, createByUser, textsOf } = yield* setup();
      const scope = threadAgent("session-1");
      const id = `mcp:launch:${yield* requestIdentity(scope, "launch", "key")}`;
      yield* createByUser(id, id, {
        messageId: MessageId.make("from-the-ui"),
        text: "From the UI",
      });
      refused(yield* call("t3_thread_launch", { message: "From the agent" }, scope), different);
      assert.deepEqual(yield* textsOf(ThreadId.make(id)), ["From the UI"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a thread agent's retry after its provider restarts repeats nothing", () =>
    Effect.gen(function* () {
      const { call, threadId, userSend, state, textsOf } = yield* setup();
      const before = threadAgent("session-1");
      const after = threadAgent("session-2");
      const sent = yield* call("t3_thread_send", { message: "Once" }, before);
      const resent = yield* call("t3_thread_send", { message: "Once" }, after);
      assert.deepEqual(yield* textsOf(threadId), ["Once"]);
      assert.deepEqual(resent.value, sent.value);
      refused(yield* call("t3_thread_send", { message: "Another" }, after), different);

      const stop = { stop: true };
      const stopped = yield* call("t3_thread_interrupt", stop, before);
      assert.equal(stopped.value.status, "interrupt_requested", stopped.text);
      yield* userSend("Working again");
      yield* call("t3_thread_interrupt", stop, after);
      assert.equal((yield* state).runs.at(-1)!.status, "starting");
      // Another thread's agent, or a client, never shares these keys.
      accepted(yield* call("t3_thread_send", { message: "From a client" }, client));
    }).pipe(Effect.provide(makeLayer())),
  );
});

describe("a request key for delegated work, secrets and links", () => {
  const session1 = threadAgent("session-1");
  const session2 = threadAgent("session-2");

  it.effect("delegate_task starts one task per key, across a restart and forgotten events", () =>
    Effect.gen(function* () {
      const { orchestrator, call, forget } = yield* setup();
      const delegate = (task: string, scope = session1) => call("delegate_task", { task }, scope);
      const first = yield* delegate("First");
      accepted(first);
      refused(yield* delegate("Second"), different);
      assert.equal((yield* delegate("First")).value.taskId, first.value.taskId);
      assert.equal((yield* delegate("First", session2)).value.taskId, first.value.taskId);
      refused(yield* delegate("Second", session2), different);
      yield* forget(callerId);
      const late = yield* delegate("First");
      accepted(late);
      assert.equal(late.value.taskId, first.value.taskId);
      const { subagents } = yield* orchestrator.getThreadProjection(callerId);
      assert.deepEqual(
        subagents.map((task) => task.prompt),
        ["First"],
      );
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a used key never hides another checkout, model, mode or title", () =>
    Effect.gen(function* () {
      const { orchestrator, call } = yield* setup();
      const asked = {
        title: "Checks",
        target: { model: "gpt-5.1-codex", options: { reasoningEffort: "high" } },
        runtimeMode: "approval-required",
        interactionMode: "plan",
      };
      const others = [
        { title: "Other" },
        { target: { ...asked.target, model: "gpt-5.2" } },
        { target: { ...asked.target, options: { reasoningEffort: "low" } } },
        { runtimeMode: "full-access" },
        { interactionMode: "default" },
      ];
      const delegate = (args: Record<string, unknown>) =>
        call("delegate_task", { task: "Test", ...asked, ...args }, session1);
      const task = yield* delegate({});
      accepted(task);
      refused(yield* delegate({ isolation: "worktree" }), different);
      for (const other of others)
        refused(
          yield* delegate(other),
          "title" in other || "target" in other ? different : unknown,
        );
      // Leaving them out follows the caller, which can change between tries.
      const { title: _title, ...untitled } = asked;
      refused(yield* call("delegate_task", { task: "Test", ...untitled }, session1), different);
      accepted(yield* call("delegate_task", { task: "Test", title: "Checks" }, session1));
      assert.equal((yield* delegate({ isolation: "shared" })).value.taskId, task.value.taskId);

      const create = (args: Record<string, unknown>) =>
        call("create_threads", { threads: [{ prompt: "Test", ...asked, ...args }] }, session1);
      const threads = yield* create({});
      accepted(threads);
      for (const other of others) refused(yield* create(other), different);
      assert.deepEqual((yield* create({})).value, threads.value);
      assert.lengthOf((yield* orchestrator.getShellSnapshot()).threads, 4);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each(["completed", "interrupted"] as const)(
    "a key from a session whose run was %s is told apart from a retry",
    (status) =>
      Effect.gen(function* () {
        const { orchestrator, call, userSend, textsOf, threadId } = yield* setup();
        const sink = yield* EventSink.EventSinkV2;
        const session = (name: string) =>
          Effect.map(DateTime.now, (now) => ({
            ...threadAgent(name),
            issuedAt: DateTime.toEpochMillis(now),
          }));
        const work = (scope: McpInvocationContext.McpInvocationScope) =>
          Effect.gen(function* () {
            const sent = yield* call("t3_thread_send", { message: "Continue" }, scope);
            const task = yield* call("delegate_task", { task: "Run the tests" }, scope);
            const created = yield* call("create_threads", { threads: [{ prompt: "Go" }] }, scope);
            for (const result of [sent, task, created]) accepted(result);
            return [sent.value.messageId, task.value.taskId, created.value.threads];
          });
        const first = yield* work(yield* session("a"));
        yield* TestClock.adjust("1 minute");
        const now = yield* DateTime.now;
        const run = (yield* orchestrator.getThreadProjection(callerId)).runs[0]!;
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("caller-ended"),
              threadId: callerId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status, startedAt: run.requestedAt, completedAt: now },
            },
          ],
        });
        yield* userSend("More work", { to: callerId });
        yield* TestClock.adjust("1 minute");
        const later = yield* session("b");
        const second = yield* work(later);
        // A completed run had its answers, so this is new work. A cut-off run may be retrying.
        for (const [index, id] of second.entries())
          (status === "completed" ? assert.notDeepEqual : assert.deepEqual)(id, first[index]);
        assert.lengthOf(yield* textsOf(threadId), status === "completed" ? 2 : 1);
        // Within this session, and after it is cut off, the same key is a retry again.
        assert.deepEqual(yield* work(later), second);
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(yield* work(yield* session("c")), second);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("create_threads starts one thread per key and position", () =>
    Effect.gen(function* () {
      const { orchestrator, call, forget, textsOf } = yield* setup();
      const create = (prompts: ReadonlyArray<string>, scope = session1) =>
        call("create_threads", { threads: prompts.map((prompt) => ({ prompt })) }, scope);
      const ids = (outcome: { readonly value: Record<string, unknown> }) =>
        (outcome.value.threads as ReadonlyArray<{ readonly threadId: ThreadId }>).map(
          (thread) => thread.threadId,
        );
      const first = yield* create(["One", "Two"]);
      accepted(first);
      refused(yield* create(["Other", "Two"]), different);
      refused(yield* create(["One", "Other", "Three"]), different);
      refused(yield* call("create_threads", { threads: [{}] }, session1), different);
      assert.deepEqual(ids(yield* create(["One", "Two"])), ids(first));
      assert.deepEqual(ids(yield* create(["One", "Two"], session2)), ids(first));
      for (const id of ids(first)) yield* forget(id);
      const late = yield* create(["One", "Two"]);
      accepted(late);
      assert.deepEqual(ids(late), ids(first));
      assert.deepEqual(yield* textsOf(ids(first)[0]!), ["One"]);
      assert.deepEqual(yield* textsOf(ids(first)[1]!), ["Two"]);
      for (const id of ids(first))
        assert.lengthOf((yield* orchestrator.getThreadProjection(id)).runs, 1);
      const threads = yield* orchestrator.getShellSnapshot();
      assert.lengthOf(threads.threads, 4);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("create_threads never takes another command for its prompt", () =>
    Effect.gen(function* () {
      const { orchestrator, call, textsOf } = yield* setup();
      const create = (thread: { readonly prompt?: string }) =>
        call("create_threads", { threads: [thread] }, session1);
      const empty = yield* create({});
      accepted(empty);
      const [thread] = empty.value.threads as ReadonlyArray<{ readonly threadId: ThreadId }>;
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:mcp:thread%3Athread%3Acaller:dispatch-thread:key:0"),
        threadId: thread!.threadId,
        title: "From the UI",
      });
      refused(yield* create({ prompt: "Start" }), different);
      assert.deepEqual(yield* textsOf(thread!.threadId), []);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("task_cancel never says a task was cancelled when its key stopped another", () =>
    Effect.gen(function* () {
      const { orchestrator, call } = yield* setup();
      const start = (task: string) =>
        call("delegate_task", { task, clientRequestId: task }, session1);
      const one = (yield* start("One")).value.taskId;
      const two = (yield* start("Two")).value.taskId;
      const cancel = (taskId: unknown) => call("task_cancel", { taskId }, session1);
      const cancelled = yield* cancel(one);
      accepted(cancelled);
      accepted(yield* cancel(one));
      const other = yield* cancel(two);
      const task = (yield* orchestrator.getThreadProjection(callerId)).subagents.find(
        ({ id }) => id === two,
      )!;
      const run = (yield* orchestrator.getThreadProjection(task.childThreadId!)).runs[0]!;
      assert.isTrue(other.failed || run.status === "interrupted", other.text);

      // A follow-up is a new task in the same child thread, which the first cancel already stopped.
      const childThreadId = (yield* orchestrator.getThreadProjection(callerId)).subagents.find(
        ({ id }) => id === one,
      )!.childThreadId!;
      const follow = yield* call(
        "t3_thread_send",
        { threadId: childThreadId, message: "Go on", clientRequestId: "follow" },
        session1,
      );
      accepted(follow);
      // The follow-up's own task must survive a cancel that is refused.
      const nested = yield* call(
        "delegate_task",
        { task: "Nested", clientRequestId: "nested" },
        {
          ...session1,
          requestNamespace: "child-session",
          thread: { ...session1.thread!, threadId: childThreadId },
        },
      );
      accepted(nested);
      refused(yield* cancel(follow.value.taskId ?? one), unknown);
      const nestedTask = (yield* orchestrator.getThreadProjection(childThreadId)).subagents.find(
        ({ id }) => id === nested.value.taskId,
      )!;
      assert.equal(nestedTask.status, "running");
      assert.equal(
        (yield* orchestrator.getThreadProjection(nestedTask.childThreadId!)).runs[0]!.status,
        "starting",
      );
      const active = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
      assert.equal(active.status, "starting");
      const fresh = yield* call(
        "task_cancel",
        { taskId: follow.value.taskId ?? one, clientRequestId: "again" },
        session1,
      );
      accepted(fresh);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("task_cancel accepts a repeat while the run it reached is still stopping", () =>
    Effect.gen(function* () {
      const { orchestrator, call } = yield* setup();
      const sink = yield* EventSink.EventSinkV2;
      const started = yield* call("delegate_task", { task: "One" }, session1);
      const childThreadId = started.value.childThreadId as ThreadId;
      const childRun = orchestrator
        .getThreadProjection(childThreadId)
        .pipe(Effect.map(({ runs }) => runs[0]!));
      const cancel = call(
        "task_cancel",
        { taskId: started.value.taskId, clientRequestId: "stop" },
        session1,
      );
      accepted(yield* cancel);
      // The provider has not confirmed the stop yet, so its run is still active.
      const run = yield* childRun;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("still-stopping"),
            threadId: childThreadId,
            runId: run.id,
            occurredAt: yield* DateTime.now,
            payload: { ...run, status: "running", completedAt: null },
          },
        ],
      });
      assert.equal((yield* childRun).status, "running");
      accepted(yield* cancel);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "task_cancel drops the completion notice of the task it names, not of an earlier one",
    () =>
      Effect.gen(function* () {
        const { orchestrator, call } = yield* setup();
        const sink = yield* EventSink.EventSinkV2;
        const started = yield* call("delegate_task", { task: "One" }, session1);
        const childThreadId = started.value.childThreadId as ThreadId;
        const cancel = (taskId: unknown) =>
          call("task_cancel", { taskId, clientRequestId: "stop" }, session1);
        accepted(yield* cancel(started.value.taskId));
        const follow = yield* call(
          "t3_thread_send",
          { threadId: childThreadId, message: "Go on", clientRequestId: "follow" },
          session1,
        );
        const taskOf = orchestrator
          .getThreadProjection(callerId)
          .pipe(
            Effect.map(({ subagents }) => subagents.find(({ id }) => id === follow.value.taskId)!),
          );
        const task = yield* taskOf;
        const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
        const now = yield* DateTime.now;
        // The follow-up finished, and its parent has not been told yet.
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("follow-up-finished"),
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
            {
              type: "subagent.updated",
              id: EventId.make("follow-up-notice"),
              threadId: callerId,
              occurredAt: now,
              payload: {
                ...task,
                status: "completed",
                result: "Done",
                completedAt: now,
                completionDelivery: { state: "pending", observedByRunId: null },
              },
            },
          ],
        });
        assert.equal((yield* taskOf).completionDelivery?.state, "pending");
        const outcome = yield* cancel(follow.value.taskId);
        accepted(outcome);
        assert.equal((yield* taskOf).completionDelivery?.state, "disposed", outcome.text);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("request_secret never answers with a secret asked for by another request", () =>
    Effect.gen(function* () {
      const { orchestrator, call } = yield* setup();
      const secrets = yield* SecretRequests.SecretRequests;
      const sink = yield* EventSink.EventSinkV2;
      const fs = yield* FileSystem.FileSystem;
      const ask = (args: Record<string, unknown>) =>
        call("request_secret", { reason: "Needed", timeoutMs: 60_000, ...args }, session1);
      const database = { label: "Database password", delivery: "file" };
      const asking = yield* ask(database).pipe(Effect.forkChild);
      const cards = orchestrator
        .getThreadProjection(callerId)
        .pipe(
          Effect.map(({ turnItems }) => turnItems.filter((item) => item.type === "secret_request")),
        );
      yield* sink
        .stream({ threadId: callerId, afterSequence: 0, eventType: "turn-item.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "turn-item.updated" && event.payload.type === "secret_request",
          ),
          Stream.runHead,
        );
      // Another request must neither wait on the open card nor close it.
      refused(yield* ask({ label: "API token", delivery: "file" }), different);
      assert.deepInclude((yield* cards)[0]!, { secretStatus: "pending" });
      yield* secrets.answer({
        threadId: callerId,
        turnItemId: (yield* cards)[0]!.id,
        answer: { type: "save", secret: "hunter2" },
      });
      yield* TestClock.adjust("2 seconds");
      const saved = yield* Fiber.join(asking);
      accepted(saved);
      assert.equal(yield* fs.readFileString(saved.value.file as string), "hunter2");
      for (const other of [
        { label: "API token", delivery: "file" },
        { ...database, delivery: "secretRef" },
        { ...database, url: "https://elsewhere.example" },
        { label: "Database password", fields: [{ name: "user", label: "User" }] },
      ]) {
        const outcome = yield* ask(other).pipe(Effect.forkChild);
        yield* TestClock.adjust("61 seconds");
        refused(yield* Fiber.join(outcome), different);
      }
      assert.equal((yield* ask(database)).value.file, saved.value.file);
      assert.lengthOf(yield* cards, 1);

      const paste = (value: string) => ask({ label: "Pasted", value, clientRequestId: "pasted" });
      const pasted = yield* paste("first");
      accepted(pasted);
      assert.equal((yield* paste("first")).value.file, pasted.value.file);
      refused(yield* paste("second"), different);
      assert.equal(yield* fs.readFileString(pasted.value.file as string), "first");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("t3_environment_link never answers for another machine", () =>
    Effect.gen(function* () {
      const { orchestrator, call } = yield* setup();
      const link = (args: Record<string, unknown>) =>
        call("t3_environment_link", { reason: "Needed", ...args }, session1);
      const first = yield* link({ url: "https://one.example" });
      accepted(first);
      refused(yield* link({ url: "https://two.example" }), different);
      refused(yield* link({ hint: "the big one" }), different);
      assert.deepEqual((yield* link({ url: "https://one.example" })).value, first.value);
      const { turnItems } = yield* orchestrator.getThreadProjection(callerId);
      assert.lengthOf(
        turnItems.filter((item) => item.type === "link_request"),
        1,
      );
      // Two calls at once both find no card, and only one of them may answer for it.
      const both = yield* Effect.forEach(
        ["https://one.example", "https://two.example"],
        (url) => link({ url, clientRequestId: "both" }),
        { concurrency: 2 },
      );
      const failed = both.filter((result) => result.failed);
      assert.lengthOf(failed, 1);
      refused(failed[0]!, different);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("schedule_task creates one schedule per key and never changes or revives it", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const hourly = { type: "interval", everyMs: 3_600_000 };
      const schedule = (args: Record<string, unknown>, scope = session1) =>
        call("schedule_task", { prompt: "First", schedule: hourly, ...args }, scope);
      const stored = service.list().pipe(Effect.map(({ tasks }) => tasks));
      const first = yield* schedule({});
      accepted(first);
      const before = yield* stored;
      for (const other of [
        { prompt: "Second" },
        { title: "Another title" },
        { schedule: { type: "interval", everyMs: 7_200_000 } },
        { schedule: { type: "webhook" } },
        { enabled: false },
        { freshSession: true },
        { sendMode: "auto" },
        { bindToCurrentThread: false },
      ])
        refused(yield* schedule(other), different);
      assert.deepEqual((yield* schedule({})).value, first.value);
      assert.deepEqual((yield* schedule({}, session2)).value, first.value);
      assert.deepEqual(yield* stored, before);

      // The user's edit stays, whether or not the retry matches what was first asked.
      yield* TestClock.adjust("1 minute");
      const task = before[0]!;
      yield* service.upsert({ ...task, prompt: "Edited by the user" });
      const cannotTell =
        /invalid_request.*cannot confirm.*Nothing was changed.*list_scheduled_tasks/;
      refused(yield* schedule({}), cannotTell);
      refused(yield* schedule({ prompt: "Second" }), cannotTell);
      assert.deepEqual(
        (yield* stored).map(({ prompt }) => prompt),
        ["Edited by the user"],
      );

      yield* service.delete({ id: task.id });
      refused(yield* schedule({}), cannotTell);
      refused(yield* schedule({}, session2), cannotTell);
      assert.isEmpty(yield* stored);
      accepted(yield* schedule({ clientRequestId: "new" }));
      assert.lengthOf(yield* stored, 1);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("schedule_task saves the schedule and its key together or not at all", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const schedule = call(
        "schedule_task",
        { prompt: "First", schedule: { type: "interval", everyMs: 3_600_000 } },
        session1,
      );
      yield* sql`CREATE TRIGGER refuse_key BEFORE INSERT ON orchestration_command_receipts
        WHEN NEW.command_type = 'scheduled-task.create' BEGIN SELECT RAISE(ABORT, 'refused'); END`;
      assert.isTrue((yield* schedule).failed);
      assert.isEmpty((yield* service.list()).tasks);
      yield* sql`DROP TRIGGER refuse_key`;
      accepted(yield* schedule);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("schedule_task compares a webhook's checks, and never assumes a one-use secret", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const webhook = (args: Record<string, unknown>) =>
        call("schedule_task", { prompt: "Hook", schedule: { type: "webhook", ...args } }, session1);
      const signature = { header: "X-Signature", encoding: "hex", prefix: "", secret: "one" };
      const first = yield* webhook({ signature });
      accepted(first);
      accepted(yield* webhook({ signature }));
      for (const other of [
        {},
        { signature: { ...signature, secret: "two" } },
        { signature: { ...signature, header: "X-Other" } },
        { signature, maxDeliveryAgeMinutes: 5 },
      ])
        refused(yield* webhook(other), different);

      const secrets = yield* SecretRequests.SecretRequests;
      const sink = yield* EventSink.EventSinkV2;
      const asking = yield* call(
        "request_secret",
        { label: "Signing secret", reason: "Needed", clientRequestId: "ask" },
        session1,
      ).pipe(Effect.forkChild);
      const card = yield* sink
        .stream({ threadId: callerId, afterSequence: 0, eventType: "turn-item.updated" })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "turn-item.updated" && event.payload.type === "secret_request"
              ? Result.succeed(event.payload.id)
              : Result.fail(undefined),
          ),
          Stream.runHead,
        );
      yield* secrets.answer({
        threadId: callerId,
        turnItemId: Option.getOrThrow(card),
        answer: { type: "save", secret: "three" },
      });
      yield* TestClock.adjust("2 seconds");
      const { secretRef } = (yield* Fiber.join(asking)).value;
      const { secret: _secret, ...unsigned } = signature;
      const byRef = () =>
        call(
          "schedule_task",
          {
            prompt: "Hook",
            schedule: { type: "webhook", signature: { ...unsigned, secretRef } },
            clientRequestId: "by-ref",
          },
          session1,
        );
      accepted(yield* byRef());
      refused(yield* byRef(), /cannot confirm/);
    }).pipe(Effect.provide(makeLayer())),
  );
});

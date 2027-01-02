// oxlint-disable effecttsgo/node-builtin-import -- temporary git repositories drive worktree retry fixtures
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as AgentRequest from "../persistence/AgentRequest.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as AgentRequests from "./AgentRequests.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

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
/** Its runs do start, so a message can join one. */
const runningAdapter = () =>
  McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: adapter.driver,
    model: modelSelection.model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
const makeLayer = (provider = adapter) => {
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
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([provider]),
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

const withoutUndefined = (args: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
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
const worktreeProjectId = ProjectId.make("project:request-key-worktree");

const makeRepo = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const repo = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-request-key-repo-")),
  );
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "request-key@example.test"],
    ["config", "user.name", "Request key"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "request-key-test", cwd: repo, args });
  }
  return { repo, git };
});

const withRepo = <A, E, R>(
  run: (repo: string, git: GitVcsDriver.GitVcsDriver["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const { repo, git } = yield* makeRepo;
    return yield* run(repo, git).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(repo, { recursive: true, force: true });
        }),
      ),
    );
  });

const seedWorktreeProject = Effect.fn("seedWorktreeProject")(function* (repo: string) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 2,
    eventId: EventId.make("seed:worktree-project"),
    aggregateKind: "project",
    aggregateId: worktreeProjectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: worktreeProjectId,
      title: "Worktree project",
      workspaceRoot: repo,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
});
/** Launch notices that send through `threads`. */
const noticesThrough = (threads: ThreadManagement.ThreadManagementService["Service"]) =>
  Layer.build(
    Layer.fresh(LaunchNotices.layer).pipe(
      Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, threads)),
    ),
  );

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
    scope: McpInvocationContext.McpInvocationScope = threadAgent("session-1"),
  ) =>
    server
      .callTool({
        name: tool,
        arguments: withoutUndefined({
          ...(tool === "t3_thread_launch"
            ? { projectId, title: "Launched", modelSelection }
            : tool.startsWith("t3_thread_")
              ? { threadId }
              : {}),
          clientRequestId: "key",
          ...args,
        }),
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        Effect.map((result) => ({
          failed: result.isError === true,
          text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
          value: Object.fromEntries(
            Object.entries((result.structuredContent ?? {}) as Record<string, unknown>).filter(
              ([k]) => k !== "replay",
            ),
          ),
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
const replayed = (outcome: Outcome) => {
  accepted(outcome);
  assert.match(outcome.text, /Earlier result.*Nothing new.*new clientRequestId/);
};
const different = /invalid_request.*already used for a different request.*Use a new key/;
describe("an agent's request key", () => {
  it.effect("a second message under a used key is refused and the first replays", () =>
    Effect.gen(function* () {
      const { call, threadId, textsOf } = yield* setup();
      const scope = threadAgent("session-1");
      const first = yield* call("t3_thread_send", { message: "First" }, scope);
      accepted(first);
      refused(yield* call("t3_thread_send", { message: "Second" }, scope), different);
      refused(
        yield* call("t3_thread_send", { message: "First", freshContext: true }, scope),
        different,
      );
      const retry = yield* call("t3_thread_send", { message: "First" }, scope);
      replayed(retry);
      assert.deepEqual(retry.value, first.value);
      yield* call("t3_thread_interrupt", { clientRequestId: "end the run" }, scope);
      const late = yield* call("t3_thread_send", { message: "First" }, scope);
      assert.deepEqual(late.value, { ...first.value, status: "interrupted" });
      assert.deepEqual(yield* textsOf(threadId), ["First"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a failed receipt write rolls back its message too", () =>
    Effect.gen(function* () {
      const { call, threadId, textsOf } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER refuse_key BEFORE INSERT ON mcp_agent_requests BEGIN SELECT RAISE(ABORT,'failed'); END`;
      const send = call("t3_thread_send", { message: "Atomic" });
      assert.isTrue((yield* send).failed);
      assert.deepEqual(yield* textsOf(threadId), []);
      yield* sql`DROP TRIGGER refuse_key`;
      accepted(yield* send);
      replayed(yield* send);
      assert.deepEqual(yield* textsOf(threadId), ["Atomic"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a queued send replays through an edit and a cancel, even after pruning", () =>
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
      const { next: _next, ...sent } = known.value;
      assert.deepEqual(cancelled.value, { ...sent, status: "cancelled" });

      const terminal = call("t3_thread_interrupt", { runId: known.value.runId });
      assert.equal((yield* terminal).value.status, "cancelled");
      const retried = yield* terminal;
      replayed(retried);
      assert.equal(retried.value.status, "cancelled");
      const forgotten = yield* queue("forgotten");
      yield* forget();
      assert.deepInclude((yield* queue("forgotten")).value, { runId: forgotten.value.runId });
      yield* edit(forgotten.value.runId);
      yield* forget();
      replayed(yield* queue("forgotten"));
      assert.lengthOf((yield* state).runs, 3);
      assert.deepEqual(yield* textsOf(threadId), ["Working", "Edited", "Edited"]);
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
        replayed(yield* call("t3_thread_interrupt", args));
        assert.equal((yield* state).runs.find((run) => run.id === later.id)!.status, "starting");
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each(["t3_thread_interrupt", "t3_queue"])(
    "%s holds a person's queued message for them and cancels an agent's",
    (tool) =>
      Effect.gen(function* () {
        const { orchestrator, threadId, call, userSend, state } = yield* setup();
        yield* userSend("Working");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("persons"),
          threadId,
          messageId: MessageId.make("persons"),
          text: "Mine",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* call("t3_thread_send", { message: "Agent's", mode: "queue" });
        const [, persons, agents] = (yield* state).runs;
        const cancel = (runId: string, clientRequestId: string) =>
          tool === "t3_queue"
            ? call(tool, {
                threadId,
                action: "cancel",
                queuedRunId: runId,
                clientRequestId: undefined,
              })
            : call(tool, { runId, clientRequestId });
        const held = yield* cancel(persons!.id, "held");
        accepted(held);
        assert.match(String(held.value.note), /^Held, not cancelled/, held.text);
        // A repeat reports the same, also for a run that is already held.
        assert.equal((yield* cancel(persons!.id, "held")).value.note, held.value.note);
        const cancelled = yield* cancel(agents!.id, "cancelled");
        accepted(cancelled);
        assert.isUndefined(cancelled.value.note);
        assert.deepEqual(
          (yield* state).runs.slice(1).map((run) => [run.status, run.queueHeld === true]),
          [
            ["queued", true],
            ["cancelled", false],
          ],
        );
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
      replayed(yield* stop);
      assert.equal((yield* state).runs[0]!.status, "starting");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a second title under a used key is refused, and the first replays after another", () =>
    Effect.gen(function* () {
      const { call, uiRename, state } = yield* setup();
      const rename = (title: string) => call("t3_thread_update", { action: "rename", title });
      assert.equal((yield* rename("First")).value.title, "First");
      refused(yield* rename("Second"), different);
      refused(yield* rename("First\nDifferent arguments"), different);
      yield* uiRename("unrelated");
      replayed(yield* rename("First"));
      assert.equal((yield* state).thread.title, "From the UI");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("recording any command marks the request as having written", () =>
    Effect.gen(function* () {
      const wrote = { value: false };
      const commits = yield* Ref.make(0);
      yield* AgentRequest.recordCommand(
        {
          resultSequence: 1,
          commandType: "thread.create",
          commandId: CommandId.make("record-without-commit"),
          threadId: callerId,
        },
        [],
      ).pipe(
        Effect.provideService(AgentRequest.Current, {
          tool: "t3_thread_send",
          restart: false,
          wrote,
          release: Effect.void,
          commit: () => Ref.update(commits, (count) => count + 1).pipe(Effect.asVoid),
        }),
      );
      assert.isTrue(wrote.value);
      assert.equal(yield* Ref.get(commits), 0);
    }),
  );

  it.effect("the final request record marks the request as written", () =>
    Effect.gen(function* () {
      const requests = yield* AgentRequests.AgentRequests;
      let wrote: { value: boolean } | undefined;
      const result = yield* requests
        .run(
          "t3_thread_update",
          { clientRequestId: "final-record" },
          AgentRequest.Current.pipe(
            Effect.map((current) => {
              wrote = current?.wrote;
              return {
                threadId: callerId,
                commandId: CommandId.make("command:final-record"),
                sequence: 1,
              };
            }),
          ),
        )
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scopeBase,
            requestNamespace: "final-record",
            thread: undefined,
            client: {
              sessionId: "link-session",
              label: "Peer",
              access: "full-access",
              linked: true,
            },
          }),
        );
      assert.isDefined(wrote);
      assert.isTrue(wrote!.value);
      assert.equal(result.threadId, callerId);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a replay failure does not claim that nothing was written", () =>
    Effect.gen(function* () {
      const requests = yield* AgentRequests.AgentRequests;
      const linkedScope: McpInvocationContext.McpInvocationScope = {
        ...scopeBase,
        requestNamespace: "replay-failure",
        thread: undefined,
        client: {
          sessionId: "link-session",
          label: "Peer",
          access: "full-access",
          linked: true,
        },
      };
      const first = yield* requests
        .run(
          "t3_thread_launch",
          { clientRequestId: "replay-failure" },
          Effect.succeed({ threadId: callerId }),
        )
        .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, linkedScope));
      assert.equal(first.threadId, callerId);
      const failed = yield* requests
        .run(
          "t3_thread_launch",
          { clientRequestId: "replay-failure" },
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Replay failed.",
            }),
          ),
        )
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, linkedScope),
          Effect.flip,
        );
      assert.notProperty(failed as unknown as Record<string, unknown>, "nothingWritten");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a commit before a refusal keeps the request uncertain", () =>
    Effect.gen(function* () {
      const requests = yield* AgentRequests.AgentRequests;
      const failed = yield* requests
        .run(
          "t3_thread_launch",
          { clientRequestId: "commit-wrote" },
          AgentRequest.Current.pipe(
            Effect.flatMap((current) =>
              current === undefined
                ? Effect.die("missing current request")
                : current.commit({ pending: true }),
            ),
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Refused after writing.",
                }),
              ),
            ),
          ),
        )
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scopeBase,
            requestNamespace: "link",
            thread: undefined,
            client: {
              sessionId: "link-session",
              label: "Peer",
              access: "full-access",
              linked: true,
            },
          }),
          Effect.flip,
        );
      const failure = failed as unknown as Record<string, unknown>;
      assert.property(failure, "nothingWritten");
      assert.strictEqual(failure.nothingWritten, false);
      assert.equal(failure.code, "invalid_request");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a linked call that wrote before thread_not_found says nothingWritten is false", () =>
    Effect.gen(function* () {
      const requests = yield* AgentRequests.AgentRequests;
      const failed = yield* requests
        .run(
          "t3_thread_launch",
          { clientRequestId: "wrote-thread-not-found" },
          AgentRequest.Current.pipe(
            Effect.flatMap((current) =>
              current === undefined
                ? Effect.die("missing current request")
                : current.commit({ pending: true }),
            ),
            Effect.andThen(
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "thread_not_found",
                  message: "Missing.",
                }),
              ),
            ),
          ),
        )
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scopeBase,
            requestNamespace: "link",
            thread: undefined,
            client: {
              sessionId: "link-session",
              label: "Peer",
              access: "full-access",
              linked: true,
            },
          }),
          Effect.flip,
        );
      const failure = failed as unknown as Record<string, unknown>;
      assert.equal(failure.code, "thread_not_found");
      assert.property(failure, "nothingWritten");
      assert.strictEqual(failure.nothingWritten, false);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a launch retry with a renamed parent replays and a changed parent id is refused", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const launch = (delegatedFrom: Record<string, unknown>) =>
        call("t3_thread_launch", { delegatedFrom });
      const parent = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread:parent"),
        title: "Before",
      };
      const first = yield* launch(parent);
      accepted(first);
      const renamed = yield* launch({ ...parent, title: "After" });
      replayed(renamed);
      assert.equal(renamed.value.threadId, first.value.threadId);
      const moved = yield* launch({ ...parent, threadId: ThreadId.make("thread:other") });
      refused(moved, different);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a launch named after its parent replays once the parent is renamed", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const launch = (title: string, parentTitle: string, clientRequestId: string) =>
        call("t3_thread_launch", {
          title,
          clientRequestId,
          delegatedFrom: {
            environmentId: EnvironmentId.make("environment-laptop"),
            threadId: ThreadId.make("thread:parent"),
            title: parentTitle,
          },
        });
      const first = yield* launch("Before", "Before", "inherited");
      accepted(first);
      const renamed = yield* launch("After", "After", "inherited");
      replayed(renamed);
      assert.equal(renamed.value.threadId, first.value.threadId);
      refused(yield* launch("Chosen", "After", "inherited"), different);
      accepted(yield* launch("Chosen", "Before", "own"));
      replayed(yield* launch("Chosen", "After", "own"));
      refused(yield* launch("Other", "After", "own"), different);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a replay does not rename the thread again", () =>
    Effect.gen(function* () {
      const { call, uiRename, state } = yield* setup();
      const rename = (title: string) => call("t3_thread_update", { action: "rename", title });
      const first = yield* rename("First");
      accepted(first);
      yield* uiRename("unrelated");
      const replay = yield* rename("First");
      replayed(replay);
      assert.equal(replay.value.title, "From the UI");
      assert.equal((yield* state).thread.title, "From the UI");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a changed secret store is told apart from a changed request", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const latestFingerprint = () =>
        sql<{ fingerprint: string }>`
          SELECT fingerprint FROM mcp_agent_requests ORDER BY rowid DESC LIMIT 1
        `.pipe(Effect.map((rows) => rows[0]!.fingerprint));
      accepted(yield* call("t3_thread_send", { message: "First", clientRequestId: "store" }));
      yield* sql`UPDATE mcp_agent_requests SET fingerprint = 'older-key-version.signature'
        WHERE fingerprint = ${yield* latestFingerprint()}`;
      const changed = yield* call("t3_thread_send", {
        message: "Second",
        clientRequestId: "store",
      });
      refused(changed, /can no longer compare this key/);
      assert.isFalse(/already used for a different request/.test(changed.text));

      accepted(yield* call("t3_thread_send", { message: "First", clientRequestId: "tagless" }));
      const fingerprint = yield* latestFingerprint();
      const untagged = fingerprint.slice(fingerprint.indexOf(".") + 1);
      yield* sql`UPDATE mcp_agent_requests SET fingerprint = ${untagged}
        WHERE fingerprint = ${fingerprint}`;
      const retry = yield* call("t3_thread_send", {
        message: "First",
        clientRequestId: "tagless",
      });
      refused(retry, /can no longer compare this key/);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a launch key starts one thread even after events are gone", () =>
    Effect.gen(function* () {
      const { orchestrator, call, forget, textsOf } = yield* setup();
      const scope = threadAgent("session-1");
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
      refused(yield* launch({ message: "Second" }), different);
      assert.deepEqual(yield* textsOf(launched), ["First"]);
      assert.lengthOf((yield* orchestrator.getThreadProjection(launched)).runs, 1);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a retry does not revive a deleted launched thread", () =>
    Effect.gen(function* () {
      const { call, orchestrator } = yield* setup();
      const threads = yield* ThreadManagement.ThreadManagementService;
      const scope = threadAgent("session-1");
      const launch = () => call("t3_thread_launch", {}, scope);
      const first = yield* launch();
      accepted(first);
      const launched = ThreadId.make(first.value.threadId as string);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-launched-thread"),
        threadId: launched,
      });
      const retry = yield* launch();
      accepted(retry);
      assert.equal(retry.value.threadId, launched);
      assert.match(retry.text, /Current details are unavailable/);
      const shell = yield* threads.getThreadShell(launched);
      assert.isNotNull(shell?.deletedAt);
      assert.lengthOf((yield* orchestrator.getShellSnapshot()).threads, 2);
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

/** Sends, and waits until the provider runs the turn, so later messages can join it. */
const startTurn = Effect.fn("startTurn")(function* <A, E>(send: Effect.Effect<A, E>) {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const sink = yield* EventSink.EventSinkV2;
  const afterSequence = yield* sink.latestSequence();
  const sent = yield* send;
  yield* worker.drain();
  yield* sink.stream({ afterSequence }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "provider-turn.updated" &&
        event.threadId === "thread:target" &&
        event.payload.status === "running",
    ),
    Stream.runHead,
    Effect.timeout("20 seconds"),
    Effect.orDie,
  );
  return sent;
});
const resultSchema = (field: string) => ({
  type: "object",
  properties: { [field]: { type: "boolean" } },
  required: [field],
});

describe("a request key for a message that joins another run", () => {
  const agent = threadAgent("session-1");

  it.live.each([{ outputSchema: resultSchema("ok") }, { freshContext: true }, {}])(
    "a delivered steer replays in a run another send opened with %j",
    (settings) =>
      Effect.gen(function* () {
        const { call, threadId, textsOf } = yield* setup();
        const task = { message: "Task", clientRequestId: "task", ...settings };
        const opened = yield* startTurn(call("t3_thread_send", task, agent));
        accepted(opened);
        const steer = (args: Record<string, unknown> = {}) =>
          call("t3_thread_send", { message: "Also this", ...args }, agent);
        const first = yield* steer();
        assert.deepInclude(first.value, { delivery: "steered", runId: opened.value.runId });
        const again = yield* steer();
        accepted(again);
        assert.deepInclude(again.value, { delivery: "steered", runId: opened.value.runId });
        // It never got settings of its own, even where the run it joined has them.
        for (const other of [
          { outputSchema: resultSchema("ok") },
          { freshContext: true },
          { mode: "restart" },
          { message: "Other" },
        ])
          refused(yield* steer(other), different);
        assert.deepEqual(yield* textsOf(threadId), ["Task", "Also this"]);
      }).pipe(Effect.scoped, Effect.provide(makeLayer(runningAdapter()))),
  );

  it.live.each([{ outputSchema: resultSchema("ok") }, { freshContext: true }])(
    "a restarted turn preserves the request of each message with %j",
    (settings) =>
      Effect.gen(function* () {
        const { call, threadId, textsOf } = yield* setup();
        const open = call(
          "t3_thread_send",
          { message: "Task", clientRequestId: "task", ...settings },
          agent,
        );
        const started = yield* startTurn(open);
        const join = { message: "Also this", mode: "restart" };
        const first = yield* call("t3_thread_send", join, agent);
        accepted(first);
        const again = yield* call("t3_thread_send", join, agent);
        replayed(again);
        assert.equal(again.value.messageId, first.value.messageId);
        const reopened = yield* open;
        replayed(reopened);
        assert.equal(reopened.value.messageId, started.value.messageId);
        refused(yield* call("t3_thread_send", { ...join, ...settings }, agent), different);
        refused(
          yield* call("t3_thread_send", { message: "Task", clientRequestId: "task" }, agent),
          different,
        );
        assert.deepEqual(yield* textsOf(threadId), ["Task", "Also this"]);
      }).pipe(Effect.scoped, Effect.provide(makeLayer(runningAdapter()))),
  );

  it.live("a queued message replays after it was moved into another send's run", () =>
    Effect.gen(function* () {
      const { orchestrator, call, threadId, textsOf } = yield* setup();
      const outputSchema = resultSchema("ok");
      const opened = yield* startTurn(
        call("t3_thread_send", { message: "Task", clientRequestId: "task", outputSchema }, agent),
      );
      const queue = (args: Record<string, unknown> = {}) =>
        call("t3_thread_send", { message: "Later", mode: "queue", ...args }, agent);
      const queued = yield* queue();
      assert.equal(queued.value.delivery, "queued", queued.text);
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote"),
        threadId,
        queuedRunId: RunId.make(queued.value.runId as string),
        targetRunId: RunId.make(opened.value.runId as string),
      });
      const again = yield* queue();
      accepted(again);
      assert.deepInclude(again.value, { delivery: "queued", runId: queued.value.runId });
      refused(yield* queue({ outputSchema }), different);
      assert.deepEqual(yield* textsOf(threadId), ["Task", "Later"]);
    }).pipe(Effect.scoped, Effect.provide(makeLayer(runningAdapter()))),
  );

  it.effect("a send that opened its run replays only with its own result schema", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const send = (outputSchema?: object) =>
        call("t3_thread_send", { message: "Task", ...(outputSchema && { outputSchema }) }, agent);
      const first = yield* send(resultSchema("ok"));
      accepted(first);
      assert.deepEqual((yield* send(resultSchema("ok"))).value, first.value);
      refused(yield* send(resultSchema("other")), different);
      refused(yield* send(), different);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a launch replays only with its own result schema", () =>
    Effect.gen(function* () {
      const { call, forget } = yield* setup();
      const launch = (clientRequestId: string, outputSchema?: object) =>
        call(
          "t3_thread_launch",
          { message: "Task", clientRequestId, ...(outputSchema && { outputSchema }) },
          agent,
        );
      for (const [key, own, other] of [
        ["plain", undefined, resultSchema("ok")],
        ["result", resultSchema("ok"), undefined],
      ] as const) {
        const first = yield* launch(key, own);
        accepted(first);
        refused(yield* launch(key, other), different);
        yield* forget(ThreadId.make(first.value.threadId as string));
        refused(yield* launch(key, other), different);
        assert.equal((yield* launch(key, own)).value.runId, first.value.runId);
      }
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("an interrupt whose events are gone answers from the request it left on its run", () =>
    Effect.gen(function* () {
      const { call, userSend, forget, state } = yield* setup();
      const sink = yield* EventSink.EventSinkV2;
      yield* userSend("Working");
      const interrupt = call("t3_thread_interrupt", {}, agent);
      const first = yield* interrupt;
      assert.equal(first.value.status, "interrupt_requested", first.text);
      yield* forget();
      const run = (yield* state).runs[0]!;
      // The provider has not confirmed yet, so the run is still active.
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("still-stopping"),
            threadId: run.threadId,
            runId: run.id,
            occurredAt: yield* DateTime.now,
            payload: { ...run, status: "running", completedAt: null },
          },
        ],
      });
      assert.deepEqual((yield* interrupt).value, first.value);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each([
    ["busy", {}],
    ["busy", { stop: true }],
    ["idle", { stop: true }],
  ] as const)(
    "on a %s thread with a running child, interrupt %j never names the child's run",
    ([parent, args]) =>
      Effect.gen(function* () {
        const { orchestrator, call, userSend } = yield* setup();
        const sink = yield* EventSink.EventSinkV2;
        const task = yield* call("delegate_task", { task: "One", clientRequestId: "one" }, agent);
        accepted(task);
        const run = (yield* orchestrator.getThreadProjection(callerId)).runs[0]!;
        const now = yield* DateTime.now;
        if (parent === "idle")
          yield* sink.write({
            events: [
              {
                type: "run.updated",
                id: EventId.make("caller-ended"),
                threadId: callerId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
        const interrupt = call("t3_thread_interrupt", { threadId: callerId, ...args });
        const first = yield* interrupt;
        accepted(first);
        assert.deepInclude(
          first.value,
          parent === "idle"
            ? { runId: null, status: "no_active_run" }
            : { runId: run.id, status: "interrupt_requested" },
        );
        // A run started since must not change whose run the retry names.
        if (parent === "busy") yield* userSend("Again", { to: callerId });
        const again = yield* interrupt;
        accepted(again);
        assert.deepEqual(again.value, first.value);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("the key that cancelled a queued run never answers for the active one", () =>
    Effect.gen(function* () {
      const { call, userSend, state } = yield* setup();
      yield* userSend("Working");
      const queued = yield* call(
        "t3_thread_send",
        { message: "Later", mode: "queue", clientRequestId: "queue" },
        agent,
      );
      const cancelled = yield* call("t3_thread_interrupt", { runId: queued.value.runId }, agent);
      accepted(cancelled);
      refused(yield* call("t3_thread_interrupt", {}, agent), different);
      assert.deepEqual(
        (yield* state).runs.map(({ status }) => status),
        ["starting", "cancelled"],
      );
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each([
    ["completed", {}],
    ["completed", { stop: true }],
    ["interrupted", {}],
    ["interrupted", { stop: true }],
  ] as const)(
    "after a session whose run was %s, interrupt %j stops only what it should",
    ([status, args]) =>
      Effect.gen(function* () {
        const { orchestrator, call, userSend, state } = yield* setup();
        const sink = yield* EventSink.EventSinkV2;
        const interrupt = Effect.gen(function* () {
          const issuedAt = DateTime.toEpochMillis(yield* DateTime.now);
          return yield* call("t3_thread_interrupt", args, { ...agent, issuedAt });
        });
        yield* userSend("One");
        const first = yield* interrupt;
        assert.equal(first.value.status, "interrupt_requested", first.text);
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
        yield* userSend("Two");
        yield* TestClock.adjust("1 minute");
        const later = yield* interrupt;
        replayed(later);
        const runs = (yield* state).runs;
        assert.equal(runs[1]!.status, "starting");
        assert.equal(later.value.runId, runs[0]!.id, later.text);
      }).pipe(Effect.provide(makeLayer())),
  );
});

describe("a request key for delegated work and links", () => {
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
      for (const other of others) refused(yield* delegate(other), different);
      // Leaving them out follows the caller, which can change between tries.
      const { title: _title, ...untitled } = asked;
      refused(yield* call("delegate_task", { task: "Test", ...untitled }, session1), different);
      refused(yield* call("delegate_task", { task: "Test", title: "Checks" }, session1), different);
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

  it.effect.each(["rolled_back", "background"] as const)(
    "a key used before rollback or by a background subagent explains its replay (%s)",
    (kind) =>
      Effect.gen(function* () {
        const { orchestrator, call, threadId, textsOf, userSend } = yield* setup();
        const sink = yield* EventSink.EventSinkV2;
        const { runs, providerThreads } = yield* orchestrator.getThreadProjection(callerId);
        const run = runs[0]!;
        const now = yield* DateTime.now;
        const end = (status: "completed" | "rolled_back") =>
          sink.write({
            events: [
              {
                type: "run.updated",
                id: EventId.make(status),
                threadId: callerId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status, startedAt: now, completedAt: now },
              },
            ],
          });
        const pending = (active: boolean) =>
          sink.write({
            events: [
              {
                type: "provider-thread.updated",
                id: EventId.make("background-" + String(active)),
                threadId: callerId,
                driver: providerThreads[0]!.driver,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  ...providerThreads[0]!,
                  pendingBackgroundTasks: active ? [{ taskId: "bg", kind: "subagent" }] : [],
                },
              },
            ],
          });
        if (kind === "background") {
          yield* end("completed");
          yield* pending(true);
        }
        const first = yield* call("t3_thread_send", { message: "Continue" }, session1);
        accepted(first);
        if (kind === "background") yield* pending(false);
        else {
          yield* end("completed");
          yield* end("rolled_back");
        }
        yield* userSend("More work", { to: callerId });
        const second = yield* call("t3_thread_send", { message: "Continue" }, session2);
        replayed(second);
        assert.equal(second.value.messageId, first.value.messageId);
        assert.deepEqual(yield* textsOf(threadId), ["Continue"]);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("delegation replays after the user changes the child's modes", () =>
    Effect.gen(function* () {
      const { call, orchestrator } = yield* setup();
      const ask = call(
        "delegate_task",
        { task: "One", runtimeMode: "approval-required" },
        session1,
      );
      const first = yield* ask;
      accepted(first);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise"),
        threadId: ThreadId.make(first.value.childThreadId as string),
        runtimeMode: "full-access",
      });
      const again = yield* ask;
      replayed(again);
      assert.equal(again.value.taskId, first.value.taskId);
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
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE mcp_agent_requests SET outcome = json_remove(outcome,'$.threads[1]')`;
      const partial = yield* create(["One", "Two"]);
      assert.match(partial.text, /Only the listed threads/);
      assert.deepEqual(ids(partial), ids(first).slice(0, 1));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("only a caller over a link is told that a refused call wrote nothing", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const linkedScope: McpInvocationContext.McpInvocationScope = {
        ...session1,
        client: { sessionId: "link-session", label: "Peer", access: "full-access", linked: true },
      };
      const missing = { projectId: ProjectId.make("project:missing") };
      const linked = yield* call(
        "t3_thread_launch",
        { ...missing, clientRequestId: "linked" },
        linkedScope,
      );
      assert.isTrue(linked.failed, linked.text);
      assert.equal(JSON.parse(linked.text).nothingWritten, true);
      const ordinary = yield* call(
        "t3_thread_launch",
        { ...missing, clientRequestId: "ordinary" },
        session1,
      );
      assert.isTrue(ordinary.failed, ordinary.text);
      assert.notProperty(JSON.parse(ordinary.text), "nothingWritten");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "a shared failure marked for a linked caller is left alone for an ordinary caller",
    () =>
      Effect.gen(function* () {
        const requests = yield* AgentRequests.AgentRequests;
        const sharedFailure = new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Shared failure.",
        });
        const linkedScope: McpInvocationContext.McpInvocationScope = {
          ...scopeBase,
          requestNamespace: "link",
          thread: undefined,
          client: {
            sessionId: "link-session",
            label: "Peer",
            access: "full-access",
            linked: true,
          },
        };
        const linked = (yield* requests
          .run("t3_thread_launch", { clientRequestId: "shared-linked" }, Effect.fail(sharedFailure))
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, linkedScope),
            Effect.flip,
          )) as OrchestratorMcpFailure;
        assert.notEqual(linked, sharedFailure);
        assert.equal(linked.code, "invalid_request");
        assert.equal(linked.message, "Shared failure.");
        assert.isTrue(linked.nothingWritten);
        const ordinary = yield* requests
          .run(
            "t3_thread_launch",
            { clientRequestId: "shared-ordinary" },
            Effect.fail(sharedFailure),
          )
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              ...scopeBase,
              requestNamespace: "ordinary",
              thread: {
                threadId: callerId,
                providerSessionId: "session-1",
                providerInstanceId: instanceId,
              },
              client: undefined,
            }),
            Effect.flip,
          );
        assert.equal(ordinary, sharedFailure);
        assert.notProperty(ordinary as unknown as Record<string, unknown>, "nothingWritten");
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

  it.effect("a nested stop cannot acknowledge a failed task cancellation", () =>
    Effect.gen(function* () {
      const { call, orchestrator } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const started = yield* call("delegate_task", { task: "Parent" });
      const threadId = started.value.childThreadId as ThreadId;
      const nested = yield* call(
        "delegate_task",
        { task: "Nested" },
        {
          ...session1,
          requestNamespace: "nested-session",
          thread: { ...session1.thread!, threadId },
        },
      );
      accepted(nested);
      const cancel = call("task_cancel", { taskId: started.value.taskId });
      const run = (id: ThreadId) =>
        orchestrator.getThreadProjection(id).pipe(Effect.map((p) => p.runs[0]!.status));
      yield* sql`CREATE TEMP TABLE fail_thread AS SELECT ${threadId} AS id`;
      yield* sql`CREATE TEMP TRIGGER fail_stop BEFORE INSERT ON orchestration_events
        WHEN NEW.stream_id IN (SELECT id FROM fail_thread) AND NEW.event_type = 'run.updated'
        BEGIN SELECT RAISE(ABORT,'stop failed'); END`;
      refused(yield* cancel, /task_not_cancellable/);
      yield* sql`DROP TRIGGER fail_stop`;
      assert.equal(yield* run(nested.value.childThreadId as ThreadId), "interrupted");
      assert.equal(yield* run(threadId), "starting");
      accepted(yield* cancel);
      assert.equal(yield* run(threadId), "interrupted");
      replayed(yield* cancel);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "an orphaned follow-up whose parent stop fails once is still cancelled by its retry",
    () =>
      Effect.gen(function* () {
        const { call, orchestrator } = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const started = yield* call("delegate_task", { task: "Parent", clientRequestId: "parent" });
        accepted(started);
        const childThreadId = started.value.childThreadId as ThreadId;
        accepted(
          yield* call("task_cancel", {
            taskId: started.value.taskId,
            clientRequestId: "stop-parent",
          }),
        );
        const follow = yield* call("t3_thread_send", {
          threadId: childThreadId,
          message: "Follow up",
          clientRequestId: "follow",
        });
        accepted(follow);
        // The follow-up's run finished and lost its task binding, while its parent task still runs.
        yield* sql`UPDATE orchestration_v2_projection_runs
        SET status = 'completed',
          payload_json = json_set(json_remove(payload_json, '$.delegatedTaskId'), '$.status', 'completed')
        WHERE run_id = ${follow.value.runId as string}`;
        const task = () =>
          orchestrator
            .getThreadProjection(callerId)
            .pipe(
              Effect.map(
                ({ subagents }) => subagents.find(({ id }) => id === follow.value.taskId)?.status,
              ),
            );
        assert.equal(yield* task(), "running");
        const cancel = call("task_cancel", {
          taskId: follow.value.taskId,
          clientRequestId: "cancel-follow",
        });
        yield* sql`CREATE TEMP TRIGGER fail_orphan_stop BEFORE INSERT ON orchestration_command_receipts
        WHEN NEW.command_type = 'subagent.stop' BEGIN SELECT RAISE(ABORT,'stop failed'); END`;
        const first = yield* cancel;
        assert.isTrue(first.failed, first.text);
        yield* sql`DROP TRIGGER fail_orphan_stop`;
        const retry = yield* cancel;
        accepted(retry);
        assert.equal(retry.value.status, "cancelled");
        assert.equal(yield* task(), "cancelled");
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "a running task's cancel records cancel_requested before a late failure and replays it",
    () =>
      Effect.gen(function* () {
        const { call } = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const started = yield* call("delegate_task", { task: "Running" }, session1);
        accepted(started);
        const cancel = () =>
          call(
            "task_cancel",
            { taskId: started.value.taskId, clientRequestId: "running-cancel" },
            session1,
          );
        yield* sql`CREATE TEMP TRIGGER fail_final_cancel BEFORE INSERT ON mcp_agent_requests
        WHEN json_extract(NEW.outcome,'$.taskId') IS NOT NULL
          AND json_extract(NEW.outcome,'$.commandId') IS NULL
        BEGIN SELECT RAISE(ABORT,'final record failed'); END`;
        const first = yield* cancel();
        assert.isTrue(first.failed, first.text);
        const retry = yield* cancel();
        replayed(retry);
        assert.equal(retry.value.status, "cancel_requested");
        yield* sql`DROP TRIGGER fail_final_cancel`;
      }).pipe(Effect.provide(makeLayer())),
  );

  it.live("a launch retry arms its completion notice again and delivers one", () =>
    Effect.gen(function* () {
      const { call, orchestrator, textsOf } = yield* setup();
      const threads = yield* ThreadManagement.ThreadManagementService;
      const attempts = yield* Ref.make(0);
      const tried = yield* Queue.unbounded<string>();
      const dispatched = yield* Queue.unbounded<string>();
      const wrapped = ThreadManagement.ThreadManagementService.of({
        ...threads,
        dispatch: (command) =>
          command.type === "message.dispatch" &&
          command.commandId.startsWith("server:launch-notice:")
            ? Ref.modify(attempts, (count) => [count, count + 1] as const).pipe(
                Effect.tap(() => Queue.offer(tried, command.commandId)),
                Effect.flatMap((count) =>
                  count === 0
                    ? Effect.die("first notice lost")
                    : threads
                        .dispatch(command)
                        .pipe(Effect.tap(() => Queue.offer(dispatched, command.commandId))),
                ),
              )
            : threads.dispatch(command),
      });
      const notices = yield* noticesThrough(wrapped);
      const launch = () =>
        call(
          "t3_thread_launch",
          { message: "Work", notifyOnCompletion: true, clientRequestId: "notice" },
          threadAgent("session-1"),
        ).pipe(Effect.provide(notices));
      const first = yield* launch();
      accepted(first);
      const launchedId = ThreadId.make(first.value.threadId as string);
      const runId = first.value.runId as RunId;
      const sink = yield* EventSink.EventSinkV2;
      const run = (yield* orchestrator.getThreadProjection(launchedId)).runs.find(
        (candidate) => candidate.id === runId,
      )!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("notice-run-ended"),
            threadId: launchedId,
            runId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      assert.isTrue(Option.isSome(yield* Queue.take(tried).pipe(Effect.timeoutOption("1 second"))));
      replayed(yield* launch());
      assert.isTrue(Option.isSome(yield* Queue.take(tried).pipe(Effect.timeoutOption("1 second"))));
      assert.isTrue(
        Option.isSome(yield* Queue.take(dispatched).pipe(Effect.timeoutOption("1 second"))),
      );
      replayed(yield* launch());
      assert.isTrue(Option.isSome(yield* Queue.take(tried).pipe(Effect.timeoutOption("1 second"))));
      assert.isTrue(
        Option.isSome(yield* Queue.take(dispatched).pipe(Effect.timeoutOption("1 second"))),
      );
      replayed(yield* launch());
      assert.isTrue(Option.isSome(yield* Queue.take(tried).pipe(Effect.timeoutOption("1 second"))));
      assert.isTrue(
        Option.isSome(yield* Queue.take(dispatched).pipe(Effect.timeoutOption("1 second"))),
      );
      const sent = (yield* textsOf(callerId)).filter((text) =>
        text.startsWith("The thread you launched"),
      );
      assert.lengthOf(sent, 1);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.live.each([
    { name: "omitted", notify: undefined },
    { name: "false", notify: false },
  ] as const)(
    "a launch replay sends no completion notice when notifyOnCompletion is $name",
    ({ notify }) =>
      Effect.gen(function* () {
        const { call, orchestrator, textsOf } = yield* setup();
        const threads = yield* ThreadManagement.ThreadManagementService;
        const attempted = yield* Queue.unbounded<string>();
        const wrapped = ThreadManagement.ThreadManagementService.of({
          ...threads,
          dispatch: (command) =>
            command.type === "message.dispatch" &&
            command.commandId.startsWith("server:launch-notice:")
              ? Queue.offer(attempted, command.commandId).pipe(
                  Effect.andThen(threads.dispatch(command)),
                )
              : threads.dispatch(command),
        });
        const notices = yield* noticesThrough(wrapped);
        const launch = () =>
          call(
            "t3_thread_launch",
            {
              message: "Work",
              clientRequestId: "quiet-notice",
              ...(notify === undefined ? {} : { notifyOnCompletion: notify }),
            },
            threadAgent("session-1"),
          ).pipe(Effect.provide(notices));
        const first = yield* launch();
        accepted(first);
        const launchedId = ThreadId.make(first.value.threadId as string);
        const runId = first.value.runId as RunId;
        const sink = yield* EventSink.EventSinkV2;
        const run = (yield* orchestrator.getThreadProjection(launchedId)).runs.find(
          (candidate) => candidate.id === runId,
        )!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("quiet-notice-run-ended"),
              threadId: launchedId,
              runId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        replayed(yield* launch());
        assert.isTrue(
          Option.isNone(yield* Queue.take(attempted).pipe(Effect.timeoutOption("1 second"))),
        );
        const sent = (yield* textsOf(callerId)).filter((text) =>
          text.startsWith("The thread you launched"),
        );
        assert.lengthOf(sent, 0);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("an empty worktree launch retries setup on its existing thread", () => {
    const attempts: ThreadId[] = [];
    return Effect.gen(function* () {
      const { call, orchestrator } = yield* setup();
      // Base validation succeeded, but the fixture's project root is unavailable at setup.
      const launch = call("t3_thread_launch", {
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      });
      const first = yield* launch;
      accepted(first);
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      yield* tracker.awaitWorkspaceRelease(attempts[0]!);
      assert.isString(yield* tracker.workspaceFailure(attempts[0]!));
      const again = yield* launch;
      assert.deepEqual(attempts, [first.value.threadId, first.value.threadId]);
      assert.match(again.text, /worktree.*(missing|not ready|unavailable)/i);
      assert.lengthOf((yield* orchestrator.getShellSnapshot()).threads, 3);
    }).pipe(
      Effect.updateService(ThreadLaunch.ThreadLaunchService, (real) =>
        ThreadLaunch.ThreadLaunchService.of({
          ...real,
          checkWorktreeBase: () => Effect.void,
          launch: (input) => {
            attempts.push(input.threadId!);
            return real.launch(input);
          },
        }),
      ),
      Effect.provide(makeLayer()),
    );
  });

  it.effect("a late retry after the thread moved to the project checkout creates no worktree", () =>
    withRepo((repo, git) =>
      Effect.gen(function* () {
        const { call, orchestrator } = yield* setup();
        yield* seedWorktreeProject(repo);
        const launch = () =>
          call(
            "t3_thread_launch",
            {
              projectId: worktreeProjectId,
              workspaceStrategy: { type: "worktree", baseRef: "main" },
              clientRequestId: "worktree-moved",
            },
            session1,
          );
        const first = yield* launch();
        accepted(first);
        const threadId = ThreadId.make(first.value.threadId as string);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.worktreePath);
        const before = (yield* git.listWorktreePaths(repo)).toSorted();
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("move-to-checkout"),
          threadId,
          branch: "main",
          worktreePath: null,
        });
        const retry = yield* launch();
        accepted(retry);
        assert.equal(retry.value.threadId, threadId);
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.worktreePath);
        assert.deepEqual((yield* git.listWorktreePaths(repo)).toSorted(), before);
      }),
    ).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a late retry while a moved thread has a running turn creates no worktree", () =>
    withRepo((repo, git) =>
      Effect.gen(function* () {
        const { call, orchestrator, userSend } = yield* setup();
        yield* seedWorktreeProject(repo);
        const launch = () =>
          call(
            "t3_thread_launch",
            {
              projectId: worktreeProjectId,
              workspaceStrategy: { type: "worktree", baseRef: "main" },
              clientRequestId: "worktree-running",
            },
            session1,
          );
        const first = yield* launch();
        accepted(first);
        const threadId = ThreadId.make(first.value.threadId as string);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.worktreePath);
        const before = (yield* git.listWorktreePaths(repo)).toSorted();
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("move-before-turn"),
          threadId,
          branch: "main",
          worktreePath: null,
        });
        yield* userSend("Work in the checkout", { to: threadId });
        const runsBefore = (yield* orchestrator.getThreadProjection(threadId)).runs.length;
        assert.isAbove(runsBefore, 0);
        const retry = yield* launch();
        accepted(retry);
        assert.equal(retry.value.threadId, threadId);
        yield* tracker.awaitWorkspaceRelease(threadId);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(after.thread.worktreePath);
        assert.lengthOf(after.runs, runsBefore);
        assert.deepEqual((yield* git.listWorktreePaths(repo)).toSorted(), before);
      }),
    ).pipe(Effect.provide(makeLayer())),
  );

  it.effect("an archived thread with unfinished setup is not resumed", () =>
    withRepo((repo, git) =>
      Effect.gen(function* () {
        const { call, orchestrator } = yield* setup();
        yield* seedWorktreeProject(repo);
        const blocker = NodePath.join(repo, ".git", "worktrees");
        NodeFS.writeFileSync(blocker, "x");
        const launch = () =>
          call(
            "t3_thread_launch",
            {
              projectId: worktreeProjectId,
              workspaceStrategy: { type: "worktree", baseRef: "main" },
              clientRequestId: "worktree-archived",
            },
            session1,
          );
        const first = yield* launch();
        accepted(first);
        const threadId = ThreadId.make(first.value.threadId as string);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.isString(yield* tracker.workspaceFailure(threadId));
        NodeFS.rmSync(blocker, { force: true });
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-unfinished"),
          threadId,
        });
        const before = (yield* git.listWorktreePaths(repo)).toSorted();
        const retry = yield* launch();
        accepted(retry);
        assert.match(retry.text, /worktree.*missing/i);
        yield* tracker.awaitWorkspaceRelease(threadId);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(after.thread.worktreePath);
        assert.isNotNull(after.thread.archivedAt);
        assert.deepEqual((yield* git.listWorktreePaths(repo)).toSorted(), before);
      }),
    ).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a thread with a message sent after failed setup is not prepared again", () =>
    withRepo((repo, git) =>
      Effect.gen(function* () {
        const { call, orchestrator, userSend, textsOf } = yield* setup();
        yield* seedWorktreeProject(repo);
        const blocker = NodePath.join(repo, ".git", "worktrees");
        NodeFS.writeFileSync(blocker, "x");
        const launch = () =>
          call(
            "t3_thread_launch",
            {
              projectId: worktreeProjectId,
              workspaceStrategy: { type: "worktree", baseRef: "main" },
              clientRequestId: "worktree-used",
            },
            session1,
          );
        const first = yield* launch();
        accepted(first);
        const threadId = ThreadId.make(first.value.threadId as string);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.awaitWorkspaceRelease(threadId);
        NodeFS.rmSync(blocker, { force: true });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("move-after-failure"),
          threadId,
          branch: "main",
          worktreePath: null,
        });
        const release = yield* tracker.holdWorkspace(threadId);
        yield* release;
        yield* userSend("Already sent", { to: threadId });
        const before = (yield* git.listWorktreePaths(repo)).toSorted();
        const retry = yield* launch();
        accepted(retry);
        assert.match(retry.text, /worktree.*missing/i);
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.worktreePath);
        assert.deepEqual((yield* git.listWorktreePaths(repo)).toSorted(), before);
        assert.deepEqual(yield* textsOf(threadId), ["Already sent"]);
      }),
    ).pipe(Effect.provide(makeLayer())),
  );

  it.effect("an untouched thread with failed setup still resumes on retry", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const { call, orchestrator } = yield* setup();
        yield* seedWorktreeProject(repo);
        const blocker = NodePath.join(repo, ".git", "worktrees");
        NodeFS.writeFileSync(blocker, "x");
        const launch = () =>
          call(
            "t3_thread_launch",
            {
              projectId: worktreeProjectId,
              workspaceStrategy: { type: "worktree", baseRef: "main" },
              clientRequestId: "worktree-resume",
            },
            session1,
          );
        const first = yield* launch();
        accepted(first);
        const threadId = ThreadId.make(first.value.threadId as string);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.isString(yield* tracker.workspaceFailure(threadId));
        NodeFS.rmSync(blocker, { force: true });
        const retry = yield* launch();
        accepted(retry);
        assert.equal(retry.value.threadId, threadId);
        yield* tracker.awaitWorkspaceRelease(threadId);
        assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.worktreePath);
      }),
    ).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a resumed worktree setup uses the base branch it recorded first", () =>
    withRepo((repo, git) =>
      Effect.gen(function* () {
        const { call, orchestrator } = yield* setup();
        yield* seedWorktreeProject(repo);
        const blocker = NodePath.join(repo, ".git", "worktrees");
        NodeFS.writeFileSync(blocker, "x");
        const launch = () =>
          call(
            "t3_thread_launch",
            {
              projectId: worktreeProjectId,
              workspaceStrategy: { type: "worktree" },
              clientRequestId: "worktree-original-base",
            },
            session1,
          );
        const first = yield* launch();
        accepted(first);
        const threadId = ThreadId.make(first.value.threadId as string);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.awaitWorkspaceRelease(threadId);
        NodeFS.rmSync(blocker, { force: true });
        const gitAt = (cwd: string, args: ReadonlyArray<string>) =>
          git
            .execute({ operation: "request-key-test", cwd, args })
            .pipe(Effect.map((result) => result.stdout.trim()));
        const mainCommit = yield* gitAt(repo, ["rev-parse", "main"]);
        yield* gitAt(repo, ["checkout", "-b", "other"]);
        yield* gitAt(repo, ["commit", "--allow-empty", "-m", "other"]);
        const otherCommit = yield* gitAt(repo, ["rev-parse", "HEAD"]);
        assert.notEqual(mainCommit, otherCommit);
        const retry = yield* launch();
        accepted(retry);
        yield* tracker.awaitWorkspaceRelease(threadId);
        const worktreePath = (yield* orchestrator.getThreadProjection(threadId)).thread
          .worktreePath;
        assert.isNotNull(worktreePath);
        assert.equal(yield* gitAt(worktreePath!, ["rev-parse", "HEAD"]), mainCommit);
      }),
    ).pipe(Effect.provide(makeLayer())),
  );

  it.effect("a follow-up to a finished child replays its task ID", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const started = yield* call("delegate_task", { task: "First" });
      accepted(yield* call("task_cancel", { taskId: started.value.taskId }));
      const send = call("t3_thread_send", {
        threadId: started.value.childThreadId,
        message: "Follow up",
      });
      const first = yield* send;
      assert.isString(first.value.taskId, first.text);
      assert.equal((yield* send).value.taskId, first.value.taskId);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("delegation retries can change how long to wait", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const started = yield* call("delegate_task", { task: "First", mode: "async" });
      accepted(yield* call("task_cancel", { taskId: started.value.taskId }));
      replayed(yield* call("delegate_task", { task: "First", mode: "wait", timeoutMs: 1234 }));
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
      replayed(yield* cancel(one));
      replayed(yield* call("task_cancel", { taskId: one }, session2));
      refused(yield* cancel(follow.value.taskId ?? one), different);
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

  it.effect("task_cancel never says a follow-up was cancelled while it waits in the queue", () =>
    Effect.gen(function* () {
      const { orchestrator, call } = yield* setup();
      const started = yield* call("delegate_task", { task: "One" }, session1);
      const threadId = started.value.childThreadId as ThreadId;
      const cancel = (taskId: unknown, clientRequestId = "cancel") =>
        call("task_cancel", { taskId, clientRequestId }, session1);
      accepted(yield* cancel(started.value.taskId));
      const send = (message: string, args = {}) =>
        call("t3_thread_send", { threadId, message, clientRequestId: message, ...args }, session1);
      accepted(yield* send("Working"));
      const queued = yield* send("Later", { mode: "queue" });
      assert.equal(queued.value.delivery, "queued", queued.text);
      // Stop holds the queue, so nothing runs and the follow-up still waits.
      accepted(yield* call("t3_thread_interrupt", { threadId, stop: true }, session1));
      const status = orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ runs }) => runs.find(({ id }) => id === queued.value.runId)!.status));
      assert.equal(yield* status, "queued");
      refused(yield* cancel(queued.value.taskId), different);
      assert.equal(yield* status, "queued");
      accepted(yield* cancel(queued.value.taskId, "again"));
      assert.equal(yield* status, "cancelled");
      accepted(yield* cancel(queued.value.taskId, "again"));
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
        refused(yield* cancel(follow.value.taskId), different);
        const outcome = yield* call(
          "task_cancel",
          { taskId: follow.value.taskId, clientRequestId: "follow-cancel" },
          session1,
        );
        accepted(outcome);
        const retry = yield* call(
          "task_cancel",
          { taskId: follow.value.taskId, clientRequestId: "follow-cancel" },
          session1,
        );
        assert.equal(retry.value.status, outcome.value.status);
        assert.equal((yield* taskOf).completionDelivery?.state, "disposed", outcome.text);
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
      const retry = yield* schedule({ enabled: true, freshSession: false, sendMode: "queue" });
      replayed(retry);
      assert.match(retry.text, /scheduledTaskId/);
      assert.deepEqual(retry.value, first.value);
      assert.deepEqual((yield* schedule({}, session2)).value, first.value);
      assert.deepEqual(yield* stored, before);

      // The user's edit stays, whether or not the retry matches what was first asked.
      yield* TestClock.adjust("1 minute");
      const task = before[0]!;
      yield* service.upsert({ ...task, prompt: "Edited by the user" });
      replayed(yield* schedule({}));
      refused(yield* schedule({ prompt: "Second" }), /Use a new key.*scheduledTaskId/);
      assert.deepEqual(
        (yield* stored).map(({ prompt }) => prompt),
        ["Edited by the user"],
      );

      const edit = (prompt: string) =>
        call(
          "schedule_task",
          { scheduledTaskId: task.id, prompt, clientRequestId: "edit" },
          session1,
        );
      accepted(yield* edit("Edited"));
      replayed(yield* edit("Edited"));
      refused(yield* edit("Other"), /Use a new key.*scheduledTaskId/);
      assert.equal((yield* stored)[0]!.prompt, "Edited");
      yield* service.delete({ id: task.id });
      replayed(yield* schedule({}));
      replayed(yield* schedule({}, session2));
      assert.isEmpty(yield* stored);
      accepted(yield* schedule({ clientRequestId: "new" }));
      assert.lengthOf(yield* stored, 1);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect.each([true, false])(
    "run_scheduled_task_now runs a schedule once per key (its own thread: %s)",
    (bindToCurrentThread) =>
      Effect.gen(function* () {
        const { call } = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const create = Effect.fnUntraced(function* (prompt: string) {
          const made = yield* call(
            "schedule_task",
            {
              prompt,
              schedule: { type: "interval", everyMs: 3_600_000 },
              bindToCurrentThread,
              clientRequestId: prompt,
            },
            session1,
          );
          accepted(made);
          return ScheduledTaskId.make(made.value.scheduledTaskId as string);
        });
        const one = yield* create("One");
        const two = yield* create("Two");
        const run = (taskId: string, clientRequestId?: string) =>
          call("run_scheduled_task_now", { taskId, clientRequestId }, session1);
        const counts = service
          .list()
          .pipe(
            Effect.map(({ tasks }) =>
              [one, two].map((id) => tasks.find((task) => task.id === id)?.runCount),
            ),
          );
        const [first, atOnce] = yield* Effect.all([run(one, "run"), run(one, "run")], {
          concurrency: 2,
        });
        accepted(first);
        assert.isString(first.value.threadId, first.text);
        assert.equal(atOnce.value.threadId, first.value.threadId, atOnce.text);
        assert.equal((yield* run(one, "run")).value.threadId, first.value.threadId);
        refused(yield* run(two, "run"), different);
        assert.deepEqual(yield* counts, [1, 0]);

        // Without a key, every call runs it, and the first key still answers for its own run.
        yield* TestClock.adjust("1 minute");
        accepted(yield* run(one));
        yield* TestClock.adjust("1 minute");
        accepted(yield* run(one));
        assert.equal((yield* run(one, "run")).value.threadId, first.value.threadId);
        assert.deepEqual(yield* counts, [3, 0]);

        yield* TestClock.adjust("1 minute");
        const original = yield* run(two, "lost");
        accepted(original);
        yield* sql`DELETE FROM orchestration_command_receipts
          WHERE command_id LIKE ${`scheduled-task:${two}:%:manual`}`;
        const lost = yield* run(two, "lost");
        accepted(lost);
        assert.equal(lost.value.threadId, original.value.threadId);
        yield* TestClock.adjust("1 minute");
        accepted(yield* run(two));
        replayed(yield* run(two, "lost"));
        yield* service.delete({ id: one });
        replayed(yield* run(one, "run"));
        refused(yield* run(one, "unused"), /not found/);
        assert.deepEqual(yield* counts, [undefined, 2]);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("run_scheduled_task_now marks the start and its key together or not at all", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const made = yield* call(
        "schedule_task",
        { prompt: "One", schedule: { type: "interval", everyMs: 3_600_000 } },
        session1,
      );
      const run = call(
        "run_scheduled_task_now",
        { taskId: made.value.scheduledTaskId, clientRequestId: "run" },
        session1,
      );
      yield* sql`CREATE TRIGGER refuse_key BEFORE INSERT ON mcp_agent_requests BEGIN SELECT RAISE(ABORT, 'refused'); END`;
      assert.isTrue((yield* run).failed);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id LIKE 'scheduled-task:%:manual'`,
        0,
      );
      yield* sql`DROP TRIGGER refuse_key`;
      accepted(yield* run);
      accepted(yield* run);
      assert.equal((yield* service.list()).tasks[0]!.runCount, 1);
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
      yield* sql`CREATE TRIGGER refuse_key BEFORE INSERT ON mcp_agent_requests BEGIN SELECT RAISE(ABORT, 'refused'); END`;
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
      replayed(yield* byRef());
    }).pipe(Effect.provide(makeLayer())),
  );
});

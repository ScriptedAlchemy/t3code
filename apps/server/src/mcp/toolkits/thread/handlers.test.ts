import { expect, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { layer as layerHandlers, normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

const instanceId = ProviderInstanceId.make("codex");
const model = "gpt-5";

it("queueEntry shows a raw DEL and cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
  // regression: #43474 a raw DEL broke the Claude thread that read it.
  expect(entry("x\u007fy")).toMatchObject({ text: "x␡y", truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("t3_queue edit keeps the context a person attached to the waiting message", () => {
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-edit"),
      title: "Queue edit",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    for (const [id, text] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const queuedRunId = runs.find((run) => run.userMessageId === "waiting")!.id;
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});

it.effect("ask_user asks once per key, and only the asking thread can withdraw", () => {
  const threadId = ThreadId.make("thread:ask");
  const otherId = ThreadId.make("thread:ask-other");
  const scope = (caller: ThreadId): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("env-local"),
    requestNamespace: `thread:${caller}`,
    thread: {
      threadId: caller,
      providerSessionId: ProviderSessionId.make(`session:${caller}`),
      providerInstanceId: instanceId,
    },
    client: undefined,
    issuedAt: 0,
    capabilities: new Set(["orchestration" as const]),
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-ask-user",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(
        McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver: ProviderDriverKind.make("codex"),
          model,
          cwd: process.cwd(),
          capabilities: CodexProviderCapabilities,
          turns: [],
        }),
      ),
    }),
    ProviderRegistryMock.layer([]),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    for (const id of [threadId, otherId]) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${id}`),
        threadId: id,
        projectId: ProjectId.make("project:ask"),
        title: "Ask",
        modelSelection: { instanceId, model },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId: id,
        messageId: MessageId.make(`message:${id}`),
        text: "Work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const call = <Name extends "ask_user" | "t3_pending_request">(
      name: Name,
      input: Parameters<typeof toolkit.handle<Name>>[1],
      caller = threadId,
    ) =>
      toolkit.handle(name, input).pipe(
        Stream.unwrap,
        Stream.runLast,
        Effect.map((last) => Option.getOrThrow(last).result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope(caller)),
      );
    const ask = (question: string, clientRequestId?: string) =>
      call("ask_user", {
        questions: [{ header: "Name", question, options: [] }],
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
      });

    const first = yield* ask("Which name?", "release-name");
    expect(yield* ask("Which name?", "release-name")).toEqual(first);
    expect(yield* ask("Which date?", "release-name")).toMatchObject({ code: "invalid_request" });
    const pending = yield* orchestrator.getThreadProjection(threadId);
    expect(pending.runtimeRequests).toMatchObject([
      { status: "pending", kind: "user_input", responseCapability: { type: "message" } },
    ]);
    const requestId = pending.runtimeRequests[0]!.id;
    expect(first).toMatchObject({ requestId });

    expect(
      yield* call("t3_pending_request", {
        action: "respond",
        requestId,
        answers: { "0": "Foreman" },
      }),
    ).toMatchObject({ message: expect.stringContaining("its own thread") });
    expect(
      yield* call("t3_pending_request", { action: "withdraw", threadId, requestId }, otherId),
    ).toMatchObject({ code: "invalid_request" });
    yield* call("t3_pending_request", { action: "withdraw", requestId });
    expect((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests).toMatchObject([
      { status: "resolved", respondedBy: { type: "agent", thread: { threadId } } },
    ]);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});

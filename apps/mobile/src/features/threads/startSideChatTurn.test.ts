import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, rs } from "@rstest/core";

import { startSideChatTurn, readSideMessage, startSavedSideChat } from "./startSideChatTurn";

const failure = AsyncResult.failure(Cause.fail(new Error("refused")));

/** Runs a turn in the side chat's stored modes, as the server does. */
function server(stored: ProviderInteractionMode, refused?: string) {
  const sideChat = {
    id: ThreadId.make("side"),
    runtimeMode: "full-access",
    interactionMode: stored,
  } as const;
  const modes: Record<string, unknown> = { ...sideChat };
  const ran: unknown[] = [];
  const command =
    (name: string, apply: (input: object) => void) =>
    async (request: { readonly input: object }) => {
      if (name === refused) return failure;
      apply(request.input);
      return AsyncResult.success(undefined);
    };
  const start = (interactionMode: ProviderInteractionMode) =>
    startSideChatTurn({
      environmentId: EnvironmentId.make("env"),
      sideChat,
      message: { text: "why?", attachments: [], titleSeed: "why?" },
      settings: {
        runtimeMode: "approval-required",
        interactionMode,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      },
      commandId: CommandId.make("command"),
      messageId: MessageId.make("message"),
      createdAt: "2026-12-22T00:00:00.000Z",
      setRuntimeMode: command("permissions", (input) => Object.assign(modes, input)),
      setInteractionMode: command("mode", (input) => Object.assign(modes, input)),
      startTurn: command("message", () => {
        ran.push([modes.runtimeMode, modes.interactionMode]);
      }),
    });
  return { ran, start };
}

it.each([
  { shown: "plan", stored: "default" },
  { shown: "default", stored: "plan" },
] as const)(
  "runs a side chat in $shown when its parent is in $stored",
  async ({ shown, stored }) => {
    const { ran, start } = server(stored);
    expect(await start(shown)).toBeNull();
    expect(ran).toEqual([["approval-required", shown]]);
  },
);

it.each(["permissions", "mode"])("sends nothing when the server refuses the %s", async (step) => {
  const { ran, start } = server("default", step);
  expect(await start("plan")).toEqual({ step, result: failure });
  expect(ran).toEqual([]);
});

it("sets both modes even when the cached shell already matches", async () => {
  const { start, ran } = server("plan", "mode");
  expect(await start("plan")).toEqual({ step: "mode", result: failure });
  expect(ran).toEqual([]);
});

it("finds the original user item beyond the latest page and after deletion, rejecting unrelated replies", async () => {
  const ids = {
    targetThreadId: ThreadId.make("side"),
    forkCommandId: CommandId.make("fork"),
    commandId: CommandId.make("send"),
    messageId: MessageId.make("message:id"),
  };
  const item = {
    type: "user_message" as const,
    threadId: ids.targetThreadId,
    messageId: ids.messageId,
  };
  expect(
    await readSideMessage(
      ids,
      async () => undefined,
      async () => ({ thread: { id: ids.targetThreadId }, runs: [], turnItems: [] }),
    ),
  ).toBeNull();
  const missing = async () => true;
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => null,
      missing,
    ),
  ).toBe("missing");
  expect(
    await readSideMessage(
      ids,
      async () => undefined,
      async () => null,
      missing,
    ),
  ).toBeNull();
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => ({
        thread: { id: ids.targetThreadId },
        runs: [{ threadId: ids.targetThreadId, userMessageId: MessageId.make("other") }],
        turnItems: [],
      }),
    ),
  ).toBe("used");
  const projection = { thread: { id: ids.targetThreadId }, runs: [], turnItems: [] };
  const archived = { ...projection, thread: { ...projection.thread, archivedAt: "archived" } };
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => archived,
    ),
  ).toBe("used");
  expect(
    await readSideMessage(
      ids,
      async () => undefined,
      async () => archived,
    ),
  ).toBeNull();
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => ({
        ...archived,
        runs: [{ userMessageId: ids.messageId }],
      }),
    ),
  ).toBe(true);
  const other = ThreadId.make("other");
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => ({
        ...projection,
        runs: [{ threadId: other, userMessageId: null }],
        turnItems: [{ threadId: other, type: "user_message" }],
      }),
    ),
  ).toBe(false);
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => ({ ...projection, thread: { ...projection.thread, deletedAt: "deleted" } }),
    ),
  ).toBe("missing");
  const lookup = async (threadId: ThreadId, itemId: string) =>
    threadId === "side" && itemId === "turn-item:message:message%3Aid" ? item : null;
  expect(await readSideMessage(ids, lookup, async () => null)).toBe(true);
  expect(
    await readSideMessage(
      ids,
      async () => ({ ...item, threadId: ThreadId.make("other") }),
      async () => null,
    ),
  ).toBeNull();
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => null,
    ),
  ).toBeNull();
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => ({
        thread: { id: ids.targetThreadId },
        runs: [{ userMessageId: ids.messageId }],
        turnItems: [],
      }),
    ),
  ).toBe(true);
  expect(
    await readSideMessage(
      ids,
      async () => null,
      async () => ({
        thread: { id: ids.targetThreadId },
        runs: [],
        turnItems: [{ type: "system_notice", policyApproval: { sourceCommandId: ids.commandId } }],
      }),
    ),
  ).toBe(true);
});

it("uses the chosen permissions after a failed mode change and checks receipts before forking", async () => {
  const source = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("parent") };
  const ids = {
    targetThreadId: ThreadId.make("side"),
    commandId: CommandId.make("send"),
    forkCommandId: CommandId.make("fork"),
    messageId: MessageId.make("message"),
  };
  const success = async () => AsyncResult.success(undefined);
  const seen: string[] = [];
  let forks = 0;
  const retry = (arrived: boolean | null, used = false) =>
    startSavedSideChat({
      source,
      attempt: { ids, sentBefore: true, replaceIds: async () => false },
      discard: () => {},
      title: "Side chat",
      message: { text: "why?", attachments: [], titleSeed: "why?" },
      settings: {
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
        runtimeMode: "full-access",
        interactionMode: "plan",
      },
      hasMessage: async () => arrived,
      forkSideChat: async () => {
        forks++;
        return success();
      },
      loadSideChat: async (id) => ({
        id,
        lineage: { parentThreadId: source.threadId, sideChat: true },
        runtimeMode: "approval-required",
        latestUserMessageAt: null,
        latestRun: used ? {} : null,
      }),
      setRuntimeMode: async ({ input }) => {
        seen.push(input.runtimeMode);
        return success();
      },
      setInteractionMode: async ({ input }) => {
        seen.push(input.interactionMode);
        return success();
      },
      startTurn: async ({ input }) => {
        seen.push(input.commandId ?? "missing");
        expect(input.freshContext).toBeUndefined();
        return success();
      },
    });
  expect(await retry(null)).toEqual({ step: "unavailable" });
  forks = 0;
  expect(await retry(true)).toBeNull();
  expect(forks).toBe(0);
  expect(await retry(false, true)).toEqual({ step: "unavailable" });
  expect(seen).toEqual([]);
  expect(await retry(false)).toBeNull();
  expect(seen).toEqual(["full-access", "plan", "send"]);
});

const wire = Schema.fromJsonString(OrchestrationV2DispatchCommandError);
const rejected = "OrchestratorCommandPreviouslyRejectedError";
const savedIds = {
  targetThreadId: ThreadId.make("side"),
  forkCommandId: CommandId.make("fork"),
  commandId: CommandId.make("send"),
  messageId: MessageId.make("message"),
};
function dispatchFailure(commandType: string, commandId: CommandId, name: string) {
  const cause = new Error("Command was previously rejected");
  cause.name = name;
  const encoded = Schema.encodeSync(wire)(
    new OrchestrationV2DispatchCommandError({
      commandId,
      commandType,
      message: cause.message,
      cause,
    }),
  );
  return AsyncResult.failure(Cause.fail(Schema.decodeSync(wire)(encoded)));
}

function retryCommands() {
  const source = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("parent") };
  const success = async () => AsyncResult.success(undefined);
  const settings = {
    runtimeMode: "approval-required",
    interactionMode: "plan",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
    freshContext: true,
  } as const;
  return {
    source,
    settings,
    message: { text: "question", attachments: [], titleSeed: "question" },
    title: "Side chat",
    attempt: { ids: savedIds, sentBefore: true, replaceIds: rs.fn(async () => false) },
    discard: rs.fn(),
    hasMessage: async () => false,
    forkSideChat: success,
    setRuntimeMode: success,
    setInteractionMode: success,
    startTurn: rs.fn(success),
    loadSideChat: async (id: ThreadId) => ({
      id,
      lineage: { parentThreadId: source.threadId, sideChat: true },
      latestRun: null,
      latestUserMessageAt: null,
    }),
  };
}

it.each([
  ["fork", "OrchestratorDispatchError"],
  ["message", "OrchestratorDispatchError"],
  ["fork", "ServerRuntimeStartupError"],
  ["message", "ServerRuntimeStartupError"],
] as const)("keeps an accepted question's IDs after %s replay returns %s", async (step, name) => {
  const commands = retryCommands();
  const fork = step === "fork";
  const response = dispatchFailure(
    fork ? "thread.fork" : "message.dispatch",
    fork ? savedIds.forkCommandId : savedIds.commandId,
    name,
  );
  const result = await startSavedSideChat<unknown>({
    ...commands,
    hasMessage: async () => (fork ? null : false),
    ...(fork ? { forkSideChat: async () => response } : { startTurn: async () => response }),
  });
  expect(result?.step).toBe(step);
  expect(commands.attempt.replaceIds).not.toHaveBeenCalled();
  expect(commands.discard).not.toHaveBeenCalled();
  expect(await startSavedSideChat({ ...commands, hasMessage: async () => true })).toBeNull();
  expect(commands.startTurn).not.toHaveBeenCalled();
});

it("reuses an empty fork after a temporary receipt failure and ignores a parent's pending clear", async () => {
  const commands = retryCommands();
  await startSavedSideChat({
    ...commands,
    forkSideChat: async () =>
      dispatchFailure("thread.fork", savedIds.forkCommandId, "OrchestratorDispatchError"),
  });
  expect(commands.attempt.replaceIds).not.toHaveBeenCalled();
  expect(commands.discard).not.toHaveBeenCalled();
  expect(await startSavedSideChat(commands)).toBeNull();
  expect(commands.startTurn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({
        threadId: savedIds.targetThreadId,
        commandId: savedIds.commandId,
      }),
    }),
  );
  expect(commands.startTurn).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.not.objectContaining({ freshContext: true }) }),
  );
});

it("only replaces a replay with a matching rejection, never a first send, mode error or another command", async () => {
  const commands = retryCommands();
  const wrong = CommandId.make("unrelated");
  const denied = async () => dispatchFailure("thread.fork", savedIds.forkCommandId, rejected);
  const unwrapped = Object.assign(new Error("failed"), {
    commandId: savedIds.forkCommandId,
    commandType: "thread.fork",
    cause: { name: rejected },
  });
  for (const override of [
    { forkSideChat: async () => dispatchFailure("thread.fork", wrong, rejected) },
    { startTurn: async () => dispatchFailure("message.dispatch", wrong, rejected) },
    { forkSideChat: async () => AsyncResult.failure(Cause.fail(unwrapped)) },
    { forkSideChat: denied, attempt: { ...commands.attempt, sentBefore: false } },
    { setInteractionMode: denied },
    { setRuntimeMode: denied },
  ]) {
    expect(await startSavedSideChat<unknown>({ ...commands, ...override })).not.toBeNull();
    expect(commands.attempt.replaceIds).not.toHaveBeenCalled();
    expect(commands.discard).not.toHaveBeenCalled();
  }
});

it("checks the receipt again after replay and refuses a shell from another parent", async () => {
  const commands = retryCommands();
  for (const answer of [true, "missing", "used"] as const) {
    let first = true;
    const result = await startSavedSideChat({
      ...commands,
      hasMessage: async () => {
        if (first) {
          first = false;
          return false;
        }
        return answer;
      },
    });
    if (answer === true) expect(result).toBeNull();
    else expect(commands.attempt.replaceIds).toHaveBeenCalledOnce();
    commands.attempt.replaceIds.mockClear();
  }
  expect(
    await startSavedSideChat({
      ...commands,
      loadSideChat: async (id) => ({
        ...(await commands.loadSideChat(id)),
        lineage: { parentThreadId: ThreadId.make("other"), sideChat: true },
      }),
    }),
  ).toEqual({ step: "unavailable" });
  expect(commands.startTurn).not.toHaveBeenCalled();
});

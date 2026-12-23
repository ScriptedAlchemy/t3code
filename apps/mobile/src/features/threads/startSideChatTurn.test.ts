import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  type ProviderInteractionMode,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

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

it("keeps a reused side chat narrow and waits for a definite answer before sending again", async () => {
  const source = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("parent") };
  const ids = {
    targetThreadId: ThreadId.make("side"),
    commandId: CommandId.make("send"),
    forkCommandId: CommandId.make("fork"),
    messageId: MessageId.make("message"),
  };
  const success = async () => AsyncResult.success(undefined);
  const seen: string[] = [];
  const retry = (arrived: boolean | null) =>
    startSavedSideChat({
      source,
      attempt: { ids, sentBefore: true },
      title: "Side chat",
      message: { text: "why?", attachments: [], titleSeed: "why?" },
      settings: {
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
        runtimeMode: "full-access",
        interactionMode: "plan",
        freshContext: true,
      },
      hasMessage: async () => arrived,
      forkSideChat: success,
      loadSideChat: async (id) => ({
        id,
        lineage: { parentThreadId: source.threadId, sideChat: true },
        runtimeMode: "approval-required",
        latestUserMessageAt: null,
        latestRun: null,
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
        expect(input.freshContext).toBe(true);
        return success();
      },
    });
  expect(await retry(null)).toEqual({ step: "unavailable" });
  expect(await retry(true)).toBeNull();
  expect(seen).toEqual([]);
  expect(await retry(false)).toBeNull();
  expect(seen).toEqual(["approval-required", "plan", "send"]);
});

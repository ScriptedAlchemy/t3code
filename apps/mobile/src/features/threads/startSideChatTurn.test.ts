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

import { startSideChatTurn } from "./startSideChatTurn";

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

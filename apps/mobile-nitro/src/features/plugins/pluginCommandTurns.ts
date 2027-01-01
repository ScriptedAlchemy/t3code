import type { PluginTurn } from "@t3tools/client-runtime/pluginRuntime/commandRules";
import {
  activeProposedPlan,
  commandProposedPlan,
  startPluginTurn,
} from "@t3tools/client-runtime/pluginRuntime/commandTurns";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";

const command =
  <W, A, E>(atom: Parameters<typeof runAtomCommand<W, A, E>>[1]) =>
  (request: W) =>
    runAtomCommand(appAtomRegistry, atom, request);

export const readThreadShell = (ref: ScopedThreadRef) =>
  appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));

/** The thread's active proposed plan as a command sees it, while the thread is idle. */
export function readCommandPlan(ref: ScopedThreadRef, idle: boolean) {
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  return commandProposedPlan(activeProposedPlan(thread?.projection ?? null), idle);
}

/** Sets the thread's interaction mode on the server, as the next message on this thread runs. */
export function setCommandInteractionMode(
  ref: ScopedThreadRef,
  interactionMode: "default" | "plan",
) {
  void runAtomCommand(appAtomRegistry, threadEnvironment.setInteractionMode, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, interactionMode },
  });
}

/**
 * Starts a command's plan or new-thread turn through the same server commands web uses. Resolves
 * the thread it started on, or null.
 */
export function startCommandTurn(input: {
  readonly ref: ScopedThreadRef;
  readonly turn: PluginTurn;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
}): Promise<ThreadId | null> {
  const shell = readThreadShell(input.ref);
  if (shell === null) return Promise.resolve(null);
  return startPluginTurn({
    turn: input.turn,
    thread: { ...shell, runtimeMode: input.runtimeMode },
    modelSelection: input.modelSelection,
    newThreadId: () => ThreadId.make(randomUUID()),
    newMessageId: () => MessageId.make(randomUUID()),
    now: () => new Date().toISOString(),
    create: command(threadEnvironment.create),
    startTurn: command(threadEnvironment.startTurn),
    remove: command(threadEnvironment.delete),
  });
}

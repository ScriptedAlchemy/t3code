import type { PluginTurn } from "@t3tools/client-runtime/pluginRuntime/commandRules";
import {
  activeProposedPlan,
  commandProposedPlan,
  panelTurnRefusal,
  startPluginTurn,
} from "@t3tools/client-runtime/pluginRuntime/commandTurns";
import type { WorkspaceTurnAnswer } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { readEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { getComposerDraftSnapshot } from "../../state/use-composer-drafts";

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
    newThreadId: () => ThreadId.make(uuidv4()),
    newMessageId: () => MessageId.make(uuidv4()),
    now: () => new Date().toISOString(),
    create: command(threadEnvironment.create),
    startTurn: command(threadEnvironment.startTurn),
    remove: command(threadEnvironment.delete),
  });
}

/** Sends a panel's message on its idle thread, with the model and mode its composer shows. */
export async function startPanelTurn(
  ref: ScopedThreadRef,
  text: string,
): Promise<WorkspaceTurnAnswer> {
  const shell = readThreadShell(ref);
  const refusal = panelTurnRefusal(
    shell,
    readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope),
  );
  if (refusal !== null || shell === null)
    return refusal ?? { status: "refused", reason: "unavailable" };
  const draft = getComposerDraftSnapshot(scopedThreadKey(ref.environmentId, ref.threadId));
  const started = await startCommandTurn({
    ref,
    turn: {
      text,
      interactionMode: draft.interactionMode ?? null,
      implementsPlanId: null,
      newThreadTitle: null,
    },
    modelSelection: draft.modelSelection ?? shell.modelSelection,
    runtimeMode: draft.runtimeMode ?? shell.runtimeMode,
  });
  return { status: started === null ? "failed" : "completed" };
}

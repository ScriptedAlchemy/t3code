import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ComposerThreadHost, ComposerTurnRequest } from "@t3tools/plugin-api/ui";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { proposedPlanTitle } from "@t3tools/shared/proposedPlanText";
import { truncate } from "@t3tools/shared/String";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import type { ComposerHandleRef } from "../../composerHandleContext";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useUiCompositionValue } from "../../federation/uiComposition";
import { useStableCallback } from "../../hooks/useStableCallback";
import { newMessageId, newThreadId } from "../../lib/utils";
import { useThreadStructureValue, waitForThreadShell } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { formatOutgoingPrompt } from "../ChatView.logic";
import { draftSendState } from "./chatViewSend";
import type { useThreadLifecycle } from "./useThreadLifecycle";

/** The newest run's plan while nothing has implemented it. */
function selectProposedPlan(structure: ThreadStructure | null) {
  if (structure === null) return null;
  const ordinals = new Map(structure.runs.map((run) => [run.id, run.ordinal]));
  const plan = structure.plans
    .filter((candidate) => candidate.kind === "proposed_plan")
    .toSorted(
      (left, right) =>
        (ordinals.get(left.runId!) ?? -1) - (ordinals.get(right.runId!) ?? -1) ||
        left.id.localeCompare(right.id),
    )
    .at(-1);
  return plan?.status === "active" ? plan : null;
}

interface ComposerThreadHostInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadBranch: string | null;
  readonly composerRef: ComposerHandleRef;
  readonly contextWindow: ContextWindowSnapshot | null | undefined;
  /** No run is going on, and no question or approval waits for the user. */
  readonly threadIdle: boolean;
  readonly canStartTurn: boolean;
  readonly canOperateThread: boolean;
  readonly compactionSupported: boolean;
  readonly compactDisabled: boolean;
  readonly defaultRuntimeMode: RuntimeMode;
  readonly onCompact: () => void;
  readonly sendStandaloneCommand: ReturnType<typeof useThreadLifecycle>["sendStandaloneCommand"];
}

/** The thread facts and actions that composer plugins get. Null while no plugin draws there. */
export function useComposerThreadHost(input: ComposerThreadHostInput): ComposerThreadHost | null {
  const { environmentId, activeThread, contextWindow } = input;
  const gt = useGT();
  const navigate = useNavigate();
  const wanted = useUiCompositionValue(
    (snapshot) =>
      snapshot.toolbar.length > 0 ||
      snapshot.decorators.length > 0 ||
      snapshot.replacement !== null ||
      snapshot.layout !== null,
  );
  const plan = useThreadStructureValue(wanted ? input.threadRef : null, selectProposedPlan);
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const deleteThread = useOrchestrationCommand(threadEnvironment.delete, { reportFailure: false });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const setDraftInteractionMode = useComposerDraftStore((store) => store.setInteractionMode);
  const startInNewThread = async (
    thread: EnvironmentThreadShell,
    title: string,
    text: string,
    turn: Pick<StartThreadTurnInput, "interactionMode" | "sourceProposedPlan"> & {
      readonly modelSelection: ModelSelection;
    },
  ) => {
    const createdAt = new Date().toISOString();
    const threadId = newThreadId();
    const runtimeMode = input.defaultRuntimeMode;
    const created = await createThread({
      environmentId,
      input: {
        threadId,
        projectId: thread.projectId,
        title,
        modelSelection: turn.modelSelection,
        runtimeMode,
        interactionMode: turn.interactionMode,
        branch: input.activeThreadBranch,
        worktreePath: thread.worktreePath,
        createdAt,
      },
    });
    const result =
      created._tag === "Failure"
        ? created
        : await startThreadTurn({
            environmentId,
            input: {
              threadId,
              message: { messageId: newMessageId(), role: "user", text, attachments: [] },
              titleSeed: title,
              runtimeMode,
              createdAt,
              ...turn,
            },
          });
    if (result._tag === "Failure") {
      // Only an empty thread is removed: once a turn started, its thread has work in it.
      if (created._tag === "Success") await deleteThread({ environmentId, input: { threadId } });
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not start the new thread`,
            description:
              error instanceof Error
                ? error.message
                : gt`An error occurred while creating the new thread.`,
          }),
        );
      }
      return false;
    }
    const threadRef = scopeThreadRef(environmentId, threadId);
    await settlePromise(() => waitForThreadShell(threadRef, 1_000));
    await settlePromise(() =>
      navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) }),
    );
    return true;
  };

  const startTurn = async (request: ComposerTurnRequest) => {
    const { sendInFlight } = draftSendState(input.routeThreadKey);
    const context = input.composerRef.current?.getSendContext();
    const text = request.text.trim();
    if (
      !input.canStartTurn ||
      !activeThread ||
      !context?.providerAvailable ||
      !text ||
      sendInFlight.current ||
      (request.implementsPlanId !== undefined && request.implementsPlanId !== plan?.id) ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return false;
    const outgoing = formatOutgoingPrompt({
      provider: context.selectedProvider,
      model: context.selectedModel,
      models: context.selectedProviderModels,
      effort: context.selectedPromptEffort,
      text,
    });
    if (input.composerRef.current?.validateProviderInput(outgoing) === false) return false;
    const interactionMode = request.interactionMode ?? context.interactionMode;
    const turn = {
      interactionMode,
      ...(request.implementsPlanId !== undefined && plan !== null
        ? { sourceProposedPlan: { threadId: activeThread.id, planId: plan.id } }
        : {}),
    };
    if (request.newThread) {
      sendInFlight.current = true;
      // Commands settle into a result, so this always runs to the end.
      const started = await startInNewThread(
        activeThread,
        truncate(request.newThread.title.trim() || activeThread.title),
        outgoing,
        { ...turn, modelSelection: context.selectedModelSelection },
      );
      sendInFlight.current = false;
      return started;
    }
    const sent = await input.sendStandaloneCommand(
      outgoing,
      gt`Failed to send the message.`,
      undefined,
      turn,
    );
    if (sent && interactionMode !== context.interactionMode)
      setDraftInteractionMode(scopeThreadRef(environmentId, activeThread.id), interactionMode);
    return sent;
  };
  const startTurnStable = useStableCallback(startTurn);
  const requestCompactStable = useStableCallback(() => {
    if (!input.compactionSupported || input.compactDisabled) return false;
    input.onCompact();
    return true;
  });
  if (!wanted) return null;

  return {
    snapshot: {
      contextWindow: contextWindow && {
        usedTokens: contextWindow.usedTokens,
        maxTokens: contextWindow.maxTokens ?? null,
        usedPercentage: contextWindow.usedPercentage,
        totalProcessedTokens: contextWindow.totalProcessedTokens ?? null,
        compactsAutomatically: contextWindow.compactsAutomatically === true,
        autoCompactThreshold: contextWindow.autoCompactThreshold ?? null,
        cost: contextWindow.cost ?? null,
      },
      proposedPlan:
        plan === null || !input.threadIdle
          ? null
          : {
              id: plan.id,
              title: proposedPlanTitle(plan.markdown) ?? null,
              markdown: plan.markdown,
            },
      compaction: input.compactionSupported
        ? {
            disabledReason: !input.compactDisabled
              ? null
              : input.canOperateThread
                ? gt`Compacting is unavailable right now`
                : gt`This connection cannot change threads.`,
          }
        : null,
      canStartTurn: input.canStartTurn,
    },
    actions: { requestCompact: requestCompactStable, startTurn: startTurnStable },
  };
}

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadOutline } from "@t3tools/client-runtime/state/models";
import { useNavigate } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { use, type RefObject } from "react";
import { newMessageId, newThreadId } from "~/lib/utils";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BackgroundThreadContext } from "./backgroundThread";

// Shared by every ChatView of a thread, so overlapping presses start one local thread.
const movingRunIds = new Set<RunId>();

/**
 * Cancels a new thread's worktree setup and sends its first message again in the project's own
 * checkout. The server owns that message once it accepts the launch, so the copy comes from there.
 */
export function useWorkLocally(input: {
  readonly environmentId: EnvironmentId;
  readonly projection: ThreadOutline | null;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: RefObject<string | null>;
  readonly cancelWorktreeSetup: () => Promise<boolean>;
}): (() => void) | null {
  const { environmentId, projection, routeThreadKey, currentRouteThreadKeyRef } = input;
  const m = useMessages();
  const navigate = useNavigate();
  // Settings and Usage keep the thread mounted behind them.
  const background = use(BackgroundThreadContext);
  const isOnScreen = useStableCallback(
    (threadKey: string) => !background && currentRouteThreadKeyRef.current === threadKey,
  );
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const preparingRun = projection?.runs.find((run) => run.status === "preparing");
  const firstMessage = preparingRun && projection?.messages.find(({ role }) => role === "user");

  const workLocally = useStableCallback(async () => {
    if (
      !projection ||
      !preparingRun ||
      !firstMessage ||
      movingRunIds.has(preparingRun.id) ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    const { thread } = projection;
    movingRunIds.add(preparingRun.id);
    const move = async () => {
      if (!(await input.cancelWorktreeSetup())) return;
      const threadId = newThreadId();
      const createdAt = new Date().toISOString();
      const { modelSelection } = preparingRun;
      const { runtimeMode, interactionMode, title } = thread;
      const started = await startThreadTurn({
        environmentId,
        input: {
          threadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: firstMessage.text,
            attachments: firstMessage.attachments,
            ...(firstMessage.context ? { context: firstMessage.context } : {}),
          },
          modelSelection,
          titleSeed: title,
          runtimeMode,
          interactionMode,
          waitForSession: true,
          bootstrap: {
            createThread: {
              projectId: thread.projectId,
              title,
              modelSelection,
              runtimeMode,
              interactionMode,
              branch: null,
              worktreePath: null,
              createdAt,
              ...(thread.captain ? { captain: true } : {}),
            },
          },
          createdAt,
        },
      });
      if (started._tag === "Failure") {
        if (isAtomCommandInterrupted(started)) return;
        const error = squashAtomCommandFailure(started);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not start thread")),
            description: error instanceof Error ? error.message : m(msg("Failed to send message.")),
          }),
        );
        return;
      }
      if (!isOnScreen(routeThreadKey)) return;
      await navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
    };
    await move().finally(() => movingRunIds.delete(preparingRun.id));
  });

  // A thread that already ran would lose its history in a new one.
  return firstMessage && firstMessage.id === preparingRun.userMessageId ? workLocally : null;
}

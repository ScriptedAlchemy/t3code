import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  CommandId,
  OrchestrationV2DispatchCommandError,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import * as Schema from "effect/Schema";
import { useRef } from "react";

import { newThreadId, randomUUID } from "~/lib/utils";
import { type SideMessageIds, useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { sideChatHasMessage } from "./sentSideMessages";

// Anything else, such as no confirmation within a minute, can follow a message the server has.
const isServerRefusal = Schema.is(OrchestrationV2DispatchCommandError);

const unconfirmedForks = makeUnconfirmedSideChatForks(() => window.sessionStorage);

type SideChatSettings = {
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection: ModelSelection | undefined;
};

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & {
  readonly titleSeed: string;
  /** The composer's settings at Send, which an upload before the start can outlast. */
  readonly settings: SideChatSettings & { readonly interactionMode: ProviderInteractionMode };
  readonly ids: SideMessageIds;
  /** An earlier page or attempt used these ids, so the server may have the message. */
  readonly sentBefore: boolean;
  /** The side chat it goes to changed: an earlier one is reused, or was no use. */
  readonly onTarget: (target: Pick<SideMessageIds, "targetThreadId" | "forkCommandId">) => void;
  /** The server refused the message itself, so its ids are used up. */
  readonly onRefused: () => void;
};

/** What a new side chat starts with: a message it sends, or a prompt left unsent in its composer. */
type SideChatStart = { readonly message?: SideChatMessage; readonly draft?: string };

/**
 * Starts side chats from `threadRef`, or offers none when it is null. `open` forks the thread,
 * sends `message` with its own settings and shows the tab; it resolves false when the side chat did
 * not start. `openDraft` leaves `draft` unsent in the side chat's composer instead, and returns false
 * at once when another side chat is still starting, so the caller can keep what it would have sent.
 */
export function useSideChat(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly readSettings: () => SideChatSettings;
  readonly onError: (message: string) => void;
}) {
  const m = useMessages();
  const pendingRef = useRef(false);
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const reportFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    input.onError(thrownErrorMessage(error, m) ?? fallback);
  };
  const start = async (
    threadRef: ScopedThreadRef,
    content: SideChatStart,
    settings: SideChatSettings,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { message, draft } = content;
    const { runtimeMode, modelSelection } = settings;
    const readTarget = (targetThreadId: ThreadId) =>
      readThreadShell(scopeThreadRef(threadRef.environmentId, targetThreadId));
    let earlier: { targetThreadId: ThreadId; commandId: CommandId } | null = null;
    if (reuseUnconfirmed && message?.sentBefore) {
      const { targetThreadId, forkCommandId } = message.ids;
      const arrived = await sideChatHasMessage(threadRef, message.ids);
      if (arrived === null) {
        input.onError(m(msg("Could not start a side chat.")));
        return false;
      }
      if (arrived) {
        useRightPanelStore.getState().openThread(threadRef, targetThreadId);
        return true;
      }
      const shell = readTarget(targetThreadId);
      if (shell && !sideChatHasStarted(shell))
        earlier = { targetThreadId, commandId: forkCommandId };
    }
    const reused = reuseUnconfirmed
      ? (earlier ?? unconfirmedForks.readReusable(threadRef, readTarget))
      : null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: newThreadId(),
      commandId: CommandId.make(randomUUID()),
    };
    message?.onTarget({ targetThreadId, forkCommandId: commandId });
    // Stored before sending so a reload while the fork is in flight still resends it.
    unconfirmedForks.write(threadRef, { targetThreadId, commandId });
    const fork = await forkSideChat({
      environmentId: threadRef.environmentId,
      input: {
        commandId,
        sourceThreadId: threadRef.threadId,
        targetThreadId,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the server as the thread title, shared by every viewer
        title: "Side chat",
      },
    });
    const outcomeUnknown =
      fork._tag === "Failure" &&
      (isAtomCommandOutcomeUnknown(fork) || isAtomCommandInterrupted(fork));
    if (!outcomeUnknown) unconfirmedForks.write(threadRef, null);
    if (fork._tag === "Failure") {
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () =>
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      discard();
      // The resent fork's side chat was deleted since; start a new one instead.
      if (reused !== null) return start(threadRef, content, settings, false);
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      return false;
    }
    const sideChat = readThreadShell(targetRef);
    if (sideChat === null) {
      input.onError(m(msg("The side chat is no longer available.")));
      discard();
      return false;
    }
    // A reused side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && sideChatHasStarted(sideChat))
      return start(threadRef, content, settings, false);
    if (runtimeMode !== sideChat.runtimeMode) {
      const mode = await setThreadRuntimeMode({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, runtimeMode, createdAt: new Date().toISOString() },
      });
      if (mode._tag === "Failure") {
        reportFailure(mode, m(msg("Could not set the side chat's permission mode.")));
        discard();
        return false;
      }
    }
    // Send before showing the tab: closing a tab whose side chat has no run deletes it.
    if (message) {
      const {
        titleSeed,
        settings: { interactionMode },
        ids,
        sentBefore: _sentBefore,
        onTarget: _onTarget,
        onRefused,
        ...content
      } = message;
      // The turn runs in the side chat's own mode, which the fork copied from its thread.
      if (interactionMode !== sideChat.interactionMode) {
        const mode = await setThreadInteractionMode({
          environmentId: threadRef.environmentId,
          input: { threadId: targetThreadId, interactionMode, createdAt: new Date().toISOString() },
        });
        if (mode._tag === "Failure") {
          reportFailure(mode, m(msg("Could not start a side chat.")));
          discard();
          return false;
        }
      }
      const turn = await startThreadTurn({
        environmentId: threadRef.environmentId,
        input: {
          threadId: targetThreadId,
          commandId: ids.commandId,
          message: { messageId: ids.messageId, role: "user", ...content },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          titleSeed,
          runtimeMode,
          interactionMode,
          createdAt: new Date().toISOString(),
          // The server confirms a resent command id from its receipt, so a lost reply cannot
          // restore a question it already accepted.
          resendUntilAnswered: true,
        },
      });
      if (turn._tag === "Failure") {
        if (isServerRefusal(squashAtomCommandFailure(turn))) onRefused();
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        discard();
        return false;
      }
    } else {
      const drafts = useComposerDraftStore.getState();
      if (modelSelection !== undefined) drafts.setModelSelection(targetRef, modelSelection);
      if (draft !== undefined) drafts.setPrompt(targetRef, draft);
    }
    useRightPanelStore.getState().openThread(threadRef, targetThreadId);
    return true;
  };
  const begin = async (content: SideChatStart) => {
    const { threadRef } = input;
    if (!threadRef || pendingRef.current) return false;
    pendingRef.current = true;
    // Read once, so a retry starts with the settings the first attempt had.
    const settings = content.message?.settings ?? input.readSettings();
    return start(threadRef, content, settings).finally(() => {
      pendingRef.current = false;
    });
  };
  return {
    available: input.threadRef !== null,
    open: useStableCallback((message?: SideChatMessage) => begin(message ? { message } : {})),
    openDraft: useStableCallback((draft: string) => {
      if (!input.threadRef || pendingRef.current) return false;
      void begin({ draft });
      return true;
    }),
  };
}

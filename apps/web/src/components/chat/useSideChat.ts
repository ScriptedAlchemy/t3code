import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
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
import { useComposerDraftStore } from "../../composerDraftStore";
import type { SendDelivery } from "../../composerDraftVersions";
import { useStableCallback } from "../../hooks/useStableCallback";
import { startPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { askAboutDeliveryInTime, isAlreadyHandled, sendDelivery } from "./savedSends";

// Anything else, such as no confirmation within a minute, can precede the message's arrival.
const isServerAnswer = Schema.is(OrchestrationV2DispatchCommandError);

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
  readonly delivery: SendDelivery;
  /** An earlier page or attempt used these ids, so the server may have the message. */
  readonly sentBefore: boolean;
  /** It goes to another side chat, or under another command id; runs before it does. */
  readonly onDelivery: (delivery: SendDelivery) => void;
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
    openPanel: ReturnType<typeof startPanelOpen>,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { message, draft } = content;
    const { runtimeMode, modelSelection } = settings;
    const readTarget = (targetThreadId: ThreadId) =>
      readThreadShell(scopeThreadRef(threadRef.environmentId, targetThreadId));
    let earlier: { targetThreadId: ThreadId; commandId: CommandId } | null = null;
    if (reuseUnconfirmed && message?.sentBefore) {
      const { threadId: targetThreadId, forkCommandId } = message.delivery;
      const answer = await askAboutDeliveryInTime(threadRef.environmentId, message.delivery);
      if (answer === null) {
        input.onError(m(msg("Could not start a side chat.")));
        return false;
      }
      if (answer === "arrived") {
        openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
        return true;
      }
      const shell = readTarget(targetThreadId);
      // Only one that is gone is replaced: a request still on its way there must not run beside it.
      if (answer === "missing" && forkCommandId && !(shell && sideChatHasStarted(shell)))
        earlier = { targetThreadId, commandId: forkCommandId };
    }
    const reused = reuseUnconfirmed
      ? (earlier ?? unconfirmedForks.readReusable(threadRef, readTarget))
      : null;
    // Other windows know the message by its saved side chat, so the first attempt goes there.
    const saved = reuseUnconfirmed && !message?.sentBefore ? message?.delivery : undefined;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: saved?.threadId ?? newThreadId(),
      commandId: saved?.forkCommandId ?? CommandId.make(randomUUID()),
    };
    const addressed = message && {
      ...message.delivery,
      threadId: targetThreadId,
      forkCommandId: commandId,
    };
    if (addressed) message.onDelivery(addressed);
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
    // Kept until the message's own outcome is known: an edited retry then reuses the side chat.
    if (!outcomeUnknown && (fork._tag === "Failure" || !message))
      unconfirmedForks.write(threadRef, null);
    if (fork._tag === "Failure") {
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () => {
      unconfirmedForks.write(threadRef, null);
      // A recovered fork may belong to another client even if it still has no messages.
      const shell = readTarget(targetThreadId);
      if (reused !== null || (shell && shell.archivedAt !== null)) return;
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    };
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      discard();
      // The resent fork's side chat was deleted since; start a new one instead.
      if (reused !== null) return start(threadRef, content, settings, openPanel, false);
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      return false;
    }
    const sideChat = readTarget(targetThreadId);
    if (sideChat === null || sideChat.archivedAt !== null) {
      input.onError(m(msg("The side chat is no longer available.")));
      return false;
    }
    // A reused side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && sideChatHasStarted(sideChat))
      return start(threadRef, content, settings, openPanel, false);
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
    if (addressed) {
      const {
        titleSeed,
        settings: { interactionMode },
        delivery: _delivery,
        sentBefore: _sentBefore,
        onDelivery,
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
      const turn = await sendDelivery(
        addressed,
        (commandId) =>
          startThreadTurn({
            environmentId: threadRef.environmentId,
            input: {
              threadId: targetThreadId,
              commandId,
              message: { messageId: addressed.messageId, role: "user", ...content },
              ...(modelSelection === undefined ? {} : { modelSelection }),
              titleSeed,
              runtimeMode,
              interactionMode,
              createdAt: new Date().toISOString(),
              // A replay after a lost reply could run under permissions another client raised since, so the
              // saved delivery asks the server what arrived instead.
              resendAfterSocketLoss: false,
            },
          }),
        onDelivery,
      );
      if (turn._tag === "Failure") {
        const error = squashAtomCommandFailure(turn);
        // It ran in another side chat, which another window had started for it.
        if (isAlreadyHandled(error)) {
          discard();
          return true;
        }
        // Without an answer the message may still arrive, and needs its side chat then.
        if (isServerAnswer(error)) discard();
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        return false;
      }
      unconfirmedForks.write(threadRef, null);
    } else {
      const drafts = useComposerDraftStore.getState();
      if (modelSelection !== undefined) drafts.setModelSelection(targetRef, modelSelection);
      if (draft !== undefined) drafts.setPrompt(targetRef, draft);
    }
    openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
    return true;
  };
  const begin = async (content: SideChatStart) => {
    const { threadRef } = input;
    if (!threadRef || pendingRef.current) return false;
    pendingRef.current = true;
    // Read once, so a retry starts with the settings the first attempt had.
    const settings = content.message?.settings ?? input.readSettings();
    return start(threadRef, content, settings, startPanelOpen()).finally(() => {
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

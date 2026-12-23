import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  type MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useEffect } from "react";

import {
  selectSentSideMessages,
  type SentSideMessage,
  showSentSideMessage,
  type SideMessageIds,
  updateSentSideMessage,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { connectionAtomRuntime } from "../../connection/runtime";
import { newMessageId, newThreadId, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import { restoreComposerDraft } from "./chatViewSend";

/** How long a reloaded page waits for its connection before it shows a message it cannot ask about. */
const ASK_TIMEOUT_MS = 5_000;

const readMessages = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:side-chat:messages",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

const isServerAnswer = Schema.is(OrchestrationV2GetThreadProjectionError);

/**
 * Whether the side chat has the message, or null when the server did not answer. One held for
 * approval is only on its approval card, which can also put it back once declined.
 */
export async function sideChatHasMessage(
  threadRef: ScopedThreadRef,
  { targetThreadId, commandId, messageId }: SideMessageIds,
): Promise<boolean | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    readMessages,
    {
      environmentId: threadRef.environmentId,
      input: { threadId: targetThreadId, fields: ["messages", "turnItems"] },
    },
    { label: readMessages.label, reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") {
    const { messages, turnItems } = result.value;
    return (
      messages.some(({ id }) => id === messageId) ||
      turnItems.some(
        (item) =>
          item.type === "system_notice" && item.policyApproval?.sourceCommandId === commandId,
      )
    );
  }
  // The server has no such side chat, or could not read it.
  return isServerAnswer(squashAtomCommandFailure(result)) ? false : null;
}

/**
 * The ids for a `/side` message: its own again if it is the thread's draft and came back unchanged.
 * Null for one that is not the draft, such as one typed in answer to a question.
 */
export function beginSideMessage(threadRef: ScopedThreadRef | null): SideMessageIds & {
  readonly sentBefore: boolean;
} {
  const shown =
    threadRef &&
    selectSentSideMessages(threadRef)(useComposerDraftStore.getState()).find(
      ({ status }) => status === "shown",
    );
  if (shown) {
    const { targetThreadId, forkCommandId, commandId, messageId } = shown;
    return { targetThreadId, forkCommandId, commandId, messageId, sentBefore: true };
  }
  return {
    targetThreadId: newThreadId(),
    forkCommandId: CommandId.make(randomUUID()),
    commandId: CommandId.make(randomUUID()),
    messageId: newMessageId(),
    sentBefore: false,
  };
}

/**
 * Settles a `/side` send. One that failed keeps its ids when it is alone in the composer again, so
 * sending it once more cannot run it twice.
 */
export function endSideMessage(
  threadRef: ScopedThreadRef,
  messageId: MessageId,
  keepsIds: boolean,
): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(threadRef);
  updateSentSideMessage(
    threadRef,
    messageId,
    keepsIds && draft ? { draft, status: "shown" } : null,
  );
}

function bringBack(threadRef: ScopedThreadRef, message: SentSideMessage) {
  if (showSentSideMessage(threadRef, message)) return;
  const { prompt, images, files, ...rest } = message.draft;
  // As a failed send does: after what the user typed since, which makes it a new message.
  restoreComposerDraft(threadRef, {
    terminalContexts: rest.terminalContexts,
    previewAnnotations: rest.previewAnnotations,
    reviewComments: rest.reviewComments,
    threadContexts: rest.threadContexts,
    environmentContexts: rest.environmentContexts,
    ...(rest.knowledgeContexts ? { knowledgeContexts: [...rest.knowledgeContexts] } : {}),
    replyTo: rest.replyTo,
    images,
    files,
    attachments: [...images, ...files],
    messageText: prompt,
    draftText: prompt,
  });
  for (const restored of rest.restoredMessages ?? []) {
    useComposerDraftStore.getState().addRestoredMessage(threadRef, restored);
  }
  updateSentSideMessage(threadRef, message.messageId, null);
}

/**
 * After a reload, brings back the thread's `/side` messages that their side chats do not have, and
 * drops those they do. `onChange` runs after the composer's draft changed.
 */
export function useSentSideMessages(threadRef: ScopedThreadRef, onChange: () => void): void {
  const messages = useComposerDraftStore(selectSentSideMessages(threadRef));
  const session = Option.getOrNull(
    AsyncResult.getOrElse(
      useAtomValue(environmentSession.transportSessionAtom(threadRef.environmentId)),
      () => Option.none(),
    ),
  );
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server about messages an earlier page sent, once per connection
  useEffect(() => {
    const ref = { environmentId, threadId };
    let current = true;
    const settle = (message: SentSideMessage, arrived: boolean | null) => {
      if (!current) return;
      const latest = selectSentSideMessages(ref)(useComposerDraftStore.getState()).find(
        ({ messageId }) => messageId === message.messageId,
      );
      if (!latest || (latest.status === "shown" && arrived !== true)) return;
      if (arrived !== true) bringBack(ref, latest);
      else if (latest.status === "shown")
        useComposerDraftStore.getState().clearComposerContent(ref);
      else updateSentSideMessage(ref, message.messageId, null);
      onChange();
    };
    const waiting = messages.filter(({ status }) => status !== "sending");
    if (session !== null) {
      for (const message of waiting) {
        void sideChatHasMessage(ref, message).then((arrived) => settle(message, arrived));
      }
      return () => {
        current = false;
      };
    }
    const timer = setTimeout(() => {
      for (const message of waiting) settle(message, null);
    }, ASK_TIMEOUT_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [environmentId, threadId, messages, session, onChange]);
}

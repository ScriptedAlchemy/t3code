import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  type EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { settleSentSideMessage } from "../../state/sent-side-messages";
import { sentSideMessagesAtom, type SideMessageIds } from "../../state/use-composer-drafts";

/** How long the app waits for its connection before it shows a message it cannot ask about. */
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
  source: ScopedThreadRef,
  { targetThreadId, commandId, messageId }: SideMessageIds,
): Promise<boolean | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    readMessages,
    {
      environmentId: source.environmentId,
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
 * After a restart, brings back the thread's `/side` messages that their side chats do not have, and
 * drops those they do.
 */
export function useSentSideMessages(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null,
  connected: boolean,
): void {
  const environmentId = thread?.environmentId ?? null;
  const threadId = thread?.id ?? null;
  const draftKey =
    environmentId === null || threadId === null ? "" : scopedThreadKey(environmentId, threadId);
  const messages = useAtomValue(sentSideMessagesAtom(draftKey));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server about messages an earlier run sent, once per connection
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const waiting = messages.filter(({ status }) => status !== "sending");
    let current = true;
    const settle = (arrived: boolean | null, message: SideMessageIds) => {
      if (current) void settleSentSideMessage(draftKey, message.messageId, arrived);
    };
    if (connected) {
      for (const message of waiting) {
        void sideChatHasMessage({ environmentId, threadId }, message).then((arrived) =>
          settle(arrived, message),
        );
      }
      return () => {
        current = false;
      };
    }
    const timer = setTimeout(() => {
      for (const message of waiting) settle(null, message);
    }, ASK_TIMEOUT_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [draftKey, environmentId, threadId, connected, messages]);
}

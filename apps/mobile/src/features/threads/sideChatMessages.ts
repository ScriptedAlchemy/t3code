import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  type EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { readSideMessage } from "./startSideChatTurn";
import {
  settleSentSideMessage,
  sentSideMessagesAtom,
  type SideMessageIds,
} from "../../state/use-composer-drafts";

/** How long the app waits for its connection before it shows a message it cannot ask about. */
const ASK_TIMEOUT_MS = 5_000;

const readMessages = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:side-chat:messages",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

const readItem = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:side-chat:item",
  tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
});

export async function sideChatHasMessage(
  source: ScopedThreadRef,
  ids: SideMessageIds,
): Promise<boolean | null> {
  const { environmentId } = source;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ASK_TIMEOUT_MS);
  const options = { reportFailure: false, reportDefect: false, signal: controller.signal };
  try {
    return await readSideMessage(
      ids,
      async (threadId, itemId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          readItem,
          { environmentId, input: { threadId, itemId } },
          { ...options, label: readItem.label },
        );
        return result._tag === "Success" ? result.value.item : undefined;
      },
      async (threadId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          readMessages,
          { environmentId, input: { threadId, fields: ["runs", "turnItems"] } },
          { ...options, label: readMessages.label },
        );
        return result._tag === "Success" ? result.value : null;
      },
    );
  } finally {
    clearTimeout(timeout);
  }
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
    if (!waiting.length) return;
    let current = true;
    const settle = (arrived: boolean | null, message: SideMessageIds) => {
      if (current) settleSentSideMessage(draftKey, message.messageId, arrived);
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

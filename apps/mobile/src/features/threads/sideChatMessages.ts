import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey } from "../../lib/scopedEntities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
} from "@t3tools/contracts/orchestrationV2";
import { useEffect } from "react";
import * as Schema from "effect/Schema";

import { connectionAtomRuntime } from "../../connection/runtime";
import { type SideMessageReceipt, watchSideMessage } from "../../state/side-message-lookup";
import { appAtomRegistry } from "../../state/atom-registry";
import { readSideMessage } from "./startSideChatTurn";
import {
  settleSentSideMessage,
  pendingSideMessageAtom,
  type SideMessageIds,
} from "../../state/use-composer-drafts";

/** How long the app waits for its connection before it shows a message it cannot ask about. */
const ASK_TIMEOUT_MS = 5_000;
const isProjectionError = Schema.is(OrchestrationV2GetThreadProjectionError);

const readMessages = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:side-chat:messages",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

const readItem = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:side-chat:item",
  tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
});

const readFamily = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:side-chat:family",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
});

export async function sideChatHasMessage(
  source: ScopedThreadRef,
  ids: SideMessageIds,
  controller = new AbortController(),
): Promise<SideMessageReceipt> {
  const { environmentId } = source;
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
        if (controller.signal.aborted) return undefined;
        const result = await runAtomCommand(
          appAtomRegistry,
          readMessages,
          { environmentId, input: { threadId, fields: ["runs", "turnItems"] } },
          { ...options, label: readMessages.label },
        );
        if (result._tag === "Success") return result.value;
        const error = squashAtomCommandFailure(result);
        return isProjectionError(error) && error.threadId === threadId ? null : undefined;
      },
      async (threadId) => {
        if (controller.signal.aborted) return false;
        // Deleted threads no longer have a projection, but their family still names the parent.
        const result = await runAtomCommand(
          appAtomRegistry,
          readFamily,
          { environmentId, input: { threadId } },
          { ...options, label: readFamily.label },
        );
        return (
          result._tag === "Success" &&
          result.value.threads.some((thread) => thread.id === source.threadId) &&
          !result.value.threads.some((thread) => thread.id === threadId)
        );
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
  discard: (ref: ScopedThreadRef) => void,
): void {
  const environmentId = thread?.environmentId ?? null;
  const threadId = thread?.id ?? null;
  const draftKey =
    environmentId === null || threadId === null ? "" : scopedThreadKey(environmentId, threadId);
  const message = useAtomValue(pendingSideMessageAtom(draftKey));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks the next unresolved question on connection changes
  useEffect(() => {
    if (!message || environmentId === null || threadId === null) return;
    if (!connected) {
      const timer = setTimeout(
        () => settleSentSideMessage(draftKey, message.messageId, null),
        ASK_TIMEOUT_MS,
      );
      return () => clearTimeout(timer);
    }
    return watchSideMessage(
      draftKey,
      message.messageId,
      (controller) => sideChatHasMessage({ environmentId, threadId }, message, controller),
      () => discard({ environmentId, threadId: message.targetThreadId }),
      settleSentSideMessage,
    );
  }, [draftKey, environmentId, threadId, connected, message, discard]);
}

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
import { useEffect } from "react";
import * as Schema from "effect/Schema";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { readSideMessage, type SideMessageReceipt } from "./startSideChatTurn";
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

// Two screens can show the same thread. Share the answer until the last reader disconnects.
const lookups = new Map<
  string,
  {
    readers: number;
    controller: AbortController;
    result: Promise<SideMessageReceipt>;
  }
>();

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
    const key = JSON.stringify([draftKey, message.messageId]);
    const controller = new AbortController();
    const lookup = lookups.get(key) ?? {
      readers: 0,
      controller,
      result: sideChatHasMessage({ environmentId, threadId }, message, controller),
    };
    lookups.set(key, lookup);
    lookup.readers++;
    let current = true;
    void lookup.result.then((arrived) => {
      if (!current) return;
      settleSentSideMessage(
        draftKey,
        message.messageId,
        typeof arrived === "string" ? false : arrived,
        undefined,
        arrived === false
          ? () => discard({ environmentId, threadId: message.targetThreadId })
          : undefined,
      );
    });
    return () => {
      current = false;
      if (--lookup.readers === 0) {
        lookups.delete(key);
        lookup.controller.abort();
      }
    };
  }, [draftKey, environmentId, threadId, connected, message, discard]);
}

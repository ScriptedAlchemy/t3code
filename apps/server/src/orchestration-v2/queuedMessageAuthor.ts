import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";

type QueuedEdit = Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>;

/**
 * An agent's edit makes the message that agent's, so nothing downstream takes its text for a
 * person's. The next edit by a person replaces that text and gives the message back its author.
 */
export function withQueuedEditAuthor(
  message: OrchestrationV2ConversationMessage,
  editor: Pick<QueuedEdit, "createdBy" | "creationSource" | "senderThreadId" | "linkedSender">,
): OrchestrationV2ConversationMessage {
  const {
    authorBeforeAgentEdit,
    senderThreadId: _senderThreadId,
    linkedSender: _linkedSender,
    ...authorless
  } = message;
  if (editor.createdBy === "agent") {
    const { createdBy, creationSource } = message;
    const original =
      authorBeforeAgentEdit ?? (createdBy === "agent" ? undefined : { createdBy, creationSource });
    return {
      ...authorless,
      createdBy: "agent",
      creationSource: editor.creationSource ?? "mcp",
      ...(editor.senderThreadId === undefined ? {} : { senderThreadId: editor.senderThreadId }),
      ...(editor.linkedSender === undefined ? {} : { linkedSender: editor.linkedSender }),
      ...(original === undefined ? {} : { authorBeforeAgentEdit: original }),
    };
  }
  return editor.createdBy === "user" && authorBeforeAgentEdit !== undefined
    ? { ...authorless, ...authorBeforeAgentEdit }
    : message;
}

/** Whose message this is to hold, keep or drop, which an agent's edit of its text does not change. */
export function queuedMessageOwner(
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "authorBeforeAgentEdit">,
) {
  return message.authorBeforeAgentEdit?.createdBy ?? message.createdBy;
}

/** Carries that owner over when a stored message is rebuilt, such as when it is sent as a steer. */
export function keptQueuedMessageOwner(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  messageId: OrchestrationV2ConversationMessage["id"],
): Pick<OrchestrationV2ConversationMessage, "authorBeforeAgentEdit"> {
  const kept = messages.find((message) => message.id === messageId)?.authorBeforeAgentEdit;
  return kept === undefined ? {} : { authorBeforeAgentEdit: kept };
}

// nativeInputRequests.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { FeatureNativeInputContinuation } from "@t3tools/plugin-api/feature-release";

type Authorship = Pick<
  OrchestrationV2ConversationMessage,
  | "role"
  | "createdBy"
  | "creationSource"
  | "scheduledTaskId"
  | "senderThreadId"
  | "linkedSender"
  | "idleCompaction"
  | "notification"
  | "delegatedCompletion"
  | "workflowScript"
>;

/** Written by a person in web or mobile: not a schedule, an agent, another client or the server. */
export function isPersonsMessage(message: Authorship): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    !message.scheduledTaskId &&
    !message.senderThreadId &&
    !message.linkedSender &&
    !message.idleCompaction &&
    !message.notification &&
    !message.delegatedCompletion &&
    !message.workflowScript
  );
}

/**
 * Whether a message committed into a run that was already there is a person's steer. Only their
 * own send is one. Another command that writes their message again is not, so it cannot undo a Stop.
 */
export function isPersonsSteer(commandType: string | undefined, message: Authorship): boolean {
  return commandType === "message.dispatch" && isPersonsMessage(message);
}

/**
 * Whether a queued message that is steered into a run takes its request along. `held` is false
 * once a Stop or a change of access ended that request, and an agent that rewrote the text made
 * the message its own.
 */
export function carriesRequest(held: boolean, message: Authorship): boolean {
  return held && isPersonsMessage(message);
}

/**
 * Whether a plugin's tools run for a request. The request of the message that started the run
 * serves every plugin. One that a continuation opened serves only the plugins that declare it.
 */
export function servesRequest(
  declared: ReadonlyArray<FeatureNativeInputContinuation> | undefined,
  opened: FeatureNativeInputContinuation | undefined,
): boolean {
  return opened === undefined || declared?.includes(opened) === true;
}

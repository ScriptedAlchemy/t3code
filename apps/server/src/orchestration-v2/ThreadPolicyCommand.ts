import { ThreadPolicyRebindRequest, type OrchestrationV2ServerCommand } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

// This host context accompanies one dispatch; it is not accepted as command payload authority.
export const ScopedThreadPolicyRequest = Context.Reference<ThreadPolicyRebindRequest | undefined>(
  "t3/orchestration-v2/ScopedThreadPolicyRequest",
  { defaultValue: () => undefined },
);

const sameRequest = Schema.toEquivalence(ThreadPolicyRebindRequest);

export function matchesScopedThreadPolicyRequest(
  request: ThreadPolicyRebindRequest,
  command: OrchestrationV2ServerCommand,
): boolean {
  return (
    command.type === "thread.policy.rebind" &&
    sameRequest(request, {
      scope: { ...request.scope, threadId: command.threadId },
      commandId: command.commandId,
      selection: command.selection,
      expectedBindingRevision: command.expectedBindingRevision,
    })
  );
}

import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ThreadPolicyRebindRequest } from "@t3tools/contracts/threadPolicy";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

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

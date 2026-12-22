import { useAtomValue } from "@effect/atom-react";
import { threadPolicyApprovalDisplay } from "@t3tools/client-runtime/thread-policy-approval";
import {
  CommandId,
  type EnvironmentId,
  type ThreadId,
  type ThreadPolicyApproval,
} from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import { type MouseEvent, use, useState } from "react";

import { randomUUID } from "../../lib/utils";
import { threadPolicyApprovals } from "../../state/threadPolicyApprovals";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { OperatorActionContext } from "./useOperatorAction";

export function ThreadPolicyApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly approval: ThreadPolicyApproval;
  readonly local: boolean;
}) {
  const m = useMessages();
  const permitted = useAtomValue(threadPolicyApprovals.respond.permissionAtom(props.environmentId));
  const canRecover = useAtomValue(
    threadPolicyApprovals.recover.permissionAtom(props.environmentId),
  );
  const state = useAtomValue(
    threadPolicyApprovals.stateAtom({
      scope: props.approval.scope,
      proposalId: props.approval.id,
    }),
  );
  const respond = useAtomCommand(threadPolicyApprovals.respond, { reportFailure: false });
  const recover = useAtomCommand(threadPolicyApprovals.recover, { reportFailure: false });
  const captureOperatorAction = use(OperatorActionContext);
  const [failed, setFailed] = useState(false);
  const display = threadPolicyApprovalDisplay(
    {
      approval: props.approval,
      state,
      local:
        props.local &&
        props.environmentId === props.approval.scope.environmentId &&
        props.threadId === props.approval.scope.threadId,
      permitted,
      failed,
    },
    m,
  );
  const answer = async (decision: "approve" | "decline", event: MouseEvent) => {
    if (!display.canRespond) return;
    const confirmApproval =
      decision === "approve" ? captureOperatorAction("approved", event) : undefined;
    setFailed(false);
    const result = await respond({
      environmentId: props.environmentId,
      input: {
        scope: props.approval.scope,
        proposalId: props.approval.id,
        digest: props.approval.digest,
        commandId: CommandId.make(randomUUID()),
        decision,
      },
    });
    // The server also answers a request that expired or changed first.
    if (result._tag === "Success" && result.value.approval.status === "approved")
      confirmApproval?.();
    setFailed(result._tag === "Failure");
  };
  const check = async () => {
    if (!display.canRecover || !canRecover || state === null) return;
    setFailed(false);
    const result = await recover({ environmentId: props.environmentId, input: state.request });
    setFailed(result._tag === "Failure");
  };
  const retry = async () => {
    if (!display.canRetry || state === null) return;
    setFailed(false);
    const result = await respond({ environmentId: props.environmentId, input: state.request });
    setFailed(result._tag === "Failure");
  };

  return (
    <section
      aria-label={display.label}
      data-operator-activity="request"
      data-v2-item-type="system_notice"
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <h3 className="text-sm font-medium text-foreground">{display.label}</h3>
      <p className="whitespace-pre-wrap wrap-anywhere text-sm text-foreground">
        {props.approval.summary}
      </p>
      {display.message !== null ? (
        <p role="status" className="text-xs text-muted-foreground">
          {display.message}
        </p>
      ) : null}
      {display.pending && props.local ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {display.uncertain ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!display.canRecover || !canRecover}
                onClick={() => void check()}
              >
                <T>Check status</T>
              </Button>
              {display.canRetry ? (
                <Button type="button" size="sm" onClick={() => void retry()}>
                  <T>Retry response</T>
                </Button>
              ) : null}
            </>
          ) : (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost-muted"
                disabled={!display.canRespond}
                onClick={(event) => void answer("decline", event)}
              >
                <T>Decline</T>
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!display.canRespond}
                onClick={(event) => void answer("approve", event)}
              >
                <T>Approve</T>
              </Button>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

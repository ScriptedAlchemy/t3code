import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { hasPendingPolicyApproval } from "@t3tools/client-runtime/thread-policy-approval";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isBuiltinChatPolicy,
  threadPolicyOf,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type ThreadPolicySummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, msg, useGT, useMessages } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";
import { useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const noPolicyStateAtom = Atom.make<null>(null);
const noPendingRebindAtom = Atom.make<null>(null);

/**
 * A thread whose policy plugin cannot load cannot send. This offers the reset to built-in chat,
 * and keeps showing a reset whose reply was lost until its receipt confirms it.
 */
export function useThreadPolicyRecoveryBanner(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly projection:
    | {
        readonly thread: { readonly policy?: ThreadPolicySummary | undefined };
        readonly turnItems: Parameters<typeof hasPendingPolicyApproval>[0];
      }
    | null
    | undefined;
}): ComposerBannerStackItem | null {
  const { environmentId, projectId, threadId } = input;
  const gt = useGT();
  const messages = useMessages();
  const policy = threadPolicyOf({ policy: input.projection?.thread.policy });
  // Built-in chat always loads, so only a plugin policy needs its availability read.
  const policyState = useAtomValue(
    threadId === null || projectId === null || isBuiltinChatPolicy(policy)
      ? noPolicyStateAtom
      : threadEnvironment.policyStateAtom({
          environmentId,
          projectId,
          threadId,
          revision: policy.revision,
        }),
  );
  const pending = useAtomValue(
    threadId === null
      ? noPendingRebindAtom
      : threadEnvironment.policyRecovery.pendingAtom({ environmentId, threadId }),
  );
  const canRecover = useAtomValue(threadEnvironment.recoverPolicy.permissionAtom(environmentId));
  const recover = useAtomCommand(threadEnvironment.policyRecovery.recover, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const state = policyState === null ? null : AsyncResult.getOrElse(policyState, () => null);
  const unavailable = state !== null && !state.availability.available;
  const expectedBindingRevision = pending?.expectedBindingRevision ?? policy.revision;
  const handleRecover = useStableCallback(async () => {
    if (threadId === null || projectId === null) return;
    setBusy(true);
    const result = await recover({ environmentId, projectId, threadId, expectedBindingRevision });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: messages(msg("Could not reset this thread's policy")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
            messages(msg("The policy change was refused.")),
        }),
      );
    }
  });
  if (threadId === null || (!unavailable && pending === null)) return null;
  return {
    id: `thread-policy-recovery:${environmentId}:${threadId}`,
    variant: unavailable ? "warning" : "info",
    group: "attention",
    icon: <ShieldAlertIcon />,
    title: unavailable
      ? gt({
          context: "banner title; the thread's selected policy plugin cannot load",
        })`This thread's policy is unavailable`
      : gt`Policy reset awaiting confirmation`,
    ...(unavailable
      ? {
          description: (
            <T>
              Messages can't be sent until this thread uses a policy that can load. Reset it to the
              built-in chat policy to continue.
            </T>
          ),
          // The description is cut to one line, and this must be read before resetting.
          ...(hasPendingPolicyApproval(input.projection?.turnItems)
            ? {
                children: (
                  <p className="ps-7 pe-2 pb-1 text-muted-foreground">
                    <T>
                      After the reset, messages waiting for approval can no longer be approved, but
                      you can put them back in the composer.
                    </T>
                  </p>
                ),
              }
            : {}),
        }
      : {}),
    actions: (
      <Button
        size="xs"
        variant="ghost"
        disabled={busy || !canRecover || projectId === null}
        onClick={() => void handleRecover()}
      >
        {pending === null
          ? gt({ context: "button; rebinds the thread to chat" })`Reset to chat policy`
          : gt({ context: "button; retries an unconfirmed rebind" })`Retry policy reset`}
      </Button>
    ),
  };
}

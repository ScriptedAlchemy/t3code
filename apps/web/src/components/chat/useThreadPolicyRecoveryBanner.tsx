import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { T, msg, useGT } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";
import { useState } from "react";
import { AsyncResult, Atom } from "effect/reactivity";

import { m } from "~/i18n/messages";
import { useStableCallback } from "../../hooks/useStableCallback";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const noPolicyStateAtom = Atom.make<null>(null);
const noPendingRebindAtom = Atom.make<null>(null);

interface ThreadPolicyRecoveryBannerInput {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly canOperate: boolean;
}

/**
 * A thread whose selected policy cannot be resolved refuses every send until it is rebound.
 * The plugin that owns the policy may be disabled or fail to load, so the host offers the
 * one way out that always exists: return the thread to the built-in chat policy.
 */
export function useThreadPolicyRecoveryBanner(
  input: ThreadPolicyRecoveryBannerInput,
): ComposerBannerStackItem | null {
  const { environmentId, projectId, threadId, canOperate } = input;
  const gt = useGT();
  const scoped = environmentId !== null && threadId !== null ? { environmentId, threadId } : null;
  const policyState = useAtomValue(
    scoped === null
      ? noPolicyStateAtom
      : threadEnvironment.policyStateAtom({
          environmentId: scoped.environmentId,
          input: { threadId: scoped.threadId },
        }),
  );
  const pending = useAtomValue(
    scoped === null ? noPendingRebindAtom : threadEnvironment.policyRecovery.pendingAtom(scoped),
  );
  const recover = useAtomCommand(threadEnvironment.policyRecovery.recover, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const state = policyState === null ? null : AsyncResult.getOrElse(policyState, () => null);
  const bindingRevision = state?.binding.revision ?? null;
  const unavailable = state !== null && !state.availability.available;
  const handleRecover = useStableCallback(async () => {
    if (scoped === null || projectId === null || bindingRevision === null) return;
    setBusy(true);
    const result = await recover({
      environmentId: scoped.environmentId,
      projectId,
      threadId: scoped.threadId,
      expectedBindingRevision: bindingRevision,
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not reset this thread's policy")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            m(msg("The policy change was refused.")),
        }),
      );
    }
  });
  if (!unavailable) return null;
  return {
    id: `thread-policy-unavailable:${environmentId ?? ""}:${threadId ?? ""}`,
    variant: "warning",
    group: "attention",
    icon: <ShieldAlertIcon />,
    title: gt("This thread's policy is unavailable", {
      $context: "banner title; the thread's selected policy plugin cannot load",
    }),
    description: (
      <T>
        Messages can't be sent until this thread uses a policy that can load. Reset it to the
        built-in chat policy to continue.
      </T>
    ),
    actions: (
      <Button size="xs" variant="ghost" disabled={busy || !canOperate} onClick={handleRecover}>
        {pending === null
          ? gt("Reset to chat policy", { $context: "button; rebinds the thread to chat" })
          : gt("Retry policy reset", { $context: "button; retries an unconfirmed rebind" })}
      </Button>
    ),
  };
}

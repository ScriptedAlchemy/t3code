import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { hasPendingPolicyApproval } from "@t3tools/client-runtime/thread-policy-approval";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isBuiltinChatPolicy, threadPolicyOf } from "@t3tools/contracts/threadPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadEnvironment, environmentThreadDetails } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const noPolicyState = Atom.make<null>(null);

export function ThreadPolicyRecoveryNotice({
  threadRef,
  projectId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
}) {
  const policy = useAtomValue(
    environmentThreadDetails.quietThreadAtom(threadRef),
    (thread) => thread?.projection.thread.policy,
  );
  const approvalsWaiting = useAtomValue(
    environmentThreadDetails.quietThreadAtom(threadRef),
    (thread) => hasPendingPolicyApproval(thread?.projection.turnItems),
  );
  const summary = threadPolicyOf({ policy });
  const result = useAtomValue(
    isBuiltinChatPolicy(summary)
      ? noPolicyState
      : threadEnvironment.policyStateAtom({ ...threadRef, projectId, revision: summary.revision }),
  );
  const pending = useAtomValue(threadEnvironment.policyRecovery.pendingAtom(threadRef));
  const canRecover = useAtomValue(
    threadEnvironment.recoverPolicy.permissionAtom(threadRef.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const m = useMessages();
  const theme = useTheme();
  const state = result === null ? null : AsyncResult.getOrElse(result, () => null);
  const unavailable = state !== null && !state.availability.available;
  if (!unavailable && pending === null) return null;
  const reset = async () => {
    setBusy(true);
    setError(null);
    const outcome = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.policyRecovery.recover,
      {
        ...threadRef,
        projectId,
        expectedBindingRevision: pending?.expectedBindingRevision ?? summary.revision,
      },
    ).finally(() => setBusy(false));
    if (outcome._tag === "Failure") {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(outcome), m) ??
          m(msg("The policy change was refused.")),
      );
    }
  };
  return (
    <View layout={{ gap: 4, padding: 8 }}>
      <Text fontSize={14} color={unavailable ? theme.warningForeground : theme.muted}>
        {unavailable
          ? m(
              msg(
                "This thread's policy is unavailable. Messages can't be sent until this thread uses a policy that can load. Reset it to the built-in chat policy to continue.",
              ),
            )
          : m(msg("Policy reset awaiting confirmation"))}
      </Text>
      {unavailable && approvalsWaiting ? (
        <Text fontSize={14} color={theme.warningForeground}>
          {m(
            msg(
              "After the reset, messages waiting for approval can no longer be approved, but you can put them back in the composer.",
            ),
          )}
        </Text>
      ) : null}
      {error === null ? null : (
        <Text fontSize={13} color={theme.warningForeground}>
          {error}
        </Text>
      )}
      <Pressable
        disabled={busy || !canRecover}
        onPress={() => void reset()}
        layout={{ minHeight: 44, justifyContent: "center" }}
      >
        <Text fontSize={14} color={theme.foreground}>
          {pending === null ? m(msg("Reset to chat policy")) : m(msg("Retry policy reset"))}
        </Text>
      </Pressable>
    </View>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * A thread whose selected policy cannot be resolved refuses every send until it is rebound.
 * The plugin that owns the policy may be disabled or fail to load, so the host offers the
 * one way out that always exists: return the thread to the built-in chat policy.
 */
export function ThreadPolicyRecoveryNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const policyState = useAtomValue(
    threadEnvironment.policyStateAtom({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const pending = useAtomValue(
    threadEnvironment.policyRecovery.pendingAtom({
      environmentId: props.environmentId,
      threadId: props.threadId,
    }),
  );
  const canRecover = useAtomValue(
    threadEnvironment.recoverPolicy.permissionAtom(props.environmentId),
  );
  const recover = useAtomCommand(threadEnvironment.policyRecovery.recover, {
    reportFailure: false,
    reportDefect: false,
  });
  const state = AsyncResult.getOrElse(policyState, () => null);
  if (state === null || state.availability.available) return null;
  const reset = async () => {
    setBusy(true);
    setError(null);
    const result = await recover({
      environmentId: props.environmentId,
      projectId: props.projectId,
      threadId: props.threadId,
      expectedBindingRevision: state.binding.revision,
    }).finally(() => setBusy(false));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt("The policy change was refused."),
      );
    }
  };
  return (
    <View className="gap-2 px-4 pb-3">
      <AppText textRole="footnote" className="text-foreground-muted">
        <T>
          This thread's policy is unavailable. Messages can't be sent until this thread uses a
          policy that can load. Reset it to the built-in chat policy to continue.
        </T>
      </AppText>
      {error === null ? null : (
        <AppText textRole="footnote" className="text-danger">
          {error}
        </AppText>
      )}
      <Button
        label={pending === null ? gt("Reset to chat policy") : gt("Retry policy reset")}
        tone="primary"
        loading={busy}
        disabled={!canRecover}
        onPress={reset}
      />
    </View>
  );
}

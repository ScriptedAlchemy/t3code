import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isBuiltinChatPolicy,
  threadPolicyOf,
  type ThreadPolicySummary,
} from "@t3tools/contracts/threadPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const noPolicyStateAtom = Atom.make<null>(null);

export function ThreadPolicyRecoveryNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly policy: ThreadPolicySummary | undefined;
  readonly approvalsWaiting: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const policy = threadPolicyOf(props);
  const policyState = useAtomValue(
    isBuiltinChatPolicy(policy)
      ? noPolicyStateAtom
      : threadEnvironment.policyStateAtom({
          environmentId: props.environmentId,
          projectId: props.projectId,
          threadId: props.threadId,
          revision: policy.revision,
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
  const state = policyState === null ? null : AsyncResult.getOrElse(policyState, () => null);
  const unavailable = state !== null && !state.availability.available;
  const bindingRevision = pending?.expectedBindingRevision ?? state?.binding.revision;
  if (bindingRevision === undefined || (!unavailable && pending === null)) return null;
  const reset = async () => {
    setBusy(true);
    setError(null);
    const result = await recover({
      environmentId: props.environmentId,
      projectId: props.projectId,
      threadId: props.threadId,
      expectedBindingRevision: bindingRevision,
    }).finally(() => setBusy(false));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`The policy change was refused.`,
      );
    }
  };
  return (
    <View className="gap-2 px-4 pb-3">
      <AppText textRole="footnote" className="text-foreground-muted">
        {unavailable ? (
          <T>
            This thread's policy is unavailable. Messages can't be sent until this thread uses a
            policy that can load. Reset it to the built-in chat policy to continue.
          </T>
        ) : (
          gt`Policy reset awaiting confirmation`
        )}
      </AppText>
      {unavailable && props.approvalsWaiting ? (
        <AppText textRole="footnote" className="text-foreground-muted">
          {gt`After the reset, messages waiting for approval can no longer be approved, but you can put them back in the composer.`}
        </AppText>
      ) : null}
      {error === null ? null : (
        <AppText textRole="footnote" className="text-danger">
          {error}
        </AppText>
      )}
      <Button
        label={pending === null ? gt`Reset to chat policy` : gt`Retry policy reset`}
        tone="primary"
        loading={busy}
        disabled={!canRecover}
        onPress={reset}
      />
    </View>
  );
}

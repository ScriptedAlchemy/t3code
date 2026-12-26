import { useAtomValue } from "@effect/atom-react";
import {
  heldApprovalMessageDisplay,
  threadPolicyApprovalDisplay,
} from "@t3tools/client-runtime/thread-policy-approval";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPolicyApproval } from "@t3tools/contracts/threadPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { uuidv4 } from "../../lib/uuid";
import { createThreadPolicyApprovalCommands } from "@t3tools/client-runtime/rpc/thread-policy-approvals";
import { connectionAtomRuntime } from "../../connection/runtime";
import { restoreHeldMessage } from "../../state/restore-held-message";
import { useAtomCommand } from "../../state/use-atom-command";

const threadPolicyApprovals = createThreadPolicyApprovalCommands(connectionAtomRuntime);
const noHeldMessageAtom = Atom.make(AsyncResult.initial<null, never>());

export function ThreadPolicyApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly approval: ThreadPolicyApproval;
  readonly local: boolean;
}) {
  const gt = useGT();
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
  const heldResult = useAtomValue(
    display.showsHeldMessage && props.environmentId === props.approval.scope.environmentId
      ? threadPolicyApprovals.messageAtom({
          environmentId: props.environmentId,
          input: { scope: props.approval.scope, proposalId: props.approval.id },
        })
      : noHeldMessageAtom,
  );
  const heldMessage = AsyncResult.getOrElse(heldResult, () => null);
  const held = heldMessage === null ? null : heldApprovalMessageDisplay(heldMessage);
  const [restoring, setRestoring] = useState(false);
  const [restoreNote, setRestoreNote] = useState<string | null>(null);
  const restore = async () => {
    if (heldMessage === null) return;
    setRestoring(true);
    setRestoreNote(null);
    const note = await restoreHeldMessage({
      environmentId: props.environmentId,
      threadId: props.threadId,
      message: { ...heldMessage, approvalId: props.approval.id },
    }).then(
      () => gt`The message is back in the composer.`,
      (error: unknown) =>
        error instanceof Error ? error.message : gt`Could not put the message back.`,
    );
    setRestoring(false);
    setRestoreNote(note);
  };
  const answer = async (decision: "approve" | "decline") => {
    if (!display.canRespond) return;
    setFailed(false);
    const result = await respond({
      environmentId: props.environmentId,
      input: {
        scope: props.approval.scope,
        proposalId: props.approval.id,
        digest: props.approval.digest,
        commandId: CommandId.make(uuidv4()),
        decision,
      },
    });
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
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <Text accessibilityRole="header" className="font-t3-bold text-base text-foreground">
        {display.label}
      </Text>
      <Text selectable className="font-sans text-sm text-foreground">
        {props.approval.summary}
      </Text>
      {held !== null ? (
        <View className="gap-2 rounded-xl bg-subtle p-3">
          {held.text !== "" ? (
            <Text selectable className="font-sans text-sm text-foreground">
              {held.text}
            </Text>
          ) : null}
          {held.attachmentNames.length > 0 ? (
            <Text className="font-sans text-xs text-foreground-muted">
              {held.attachmentNames.join("\n")}
            </Text>
          ) : null}
        </View>
      ) : heldResult._tag === "Failure" ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {gt`The message could not be loaded.`}
        </Text>
      ) : null}
      {display.message !== null ? (
        <Text accessibilityLiveRegion="polite" className="font-sans text-xs text-foreground-muted">
          {display.message}
        </Text>
      ) : null}
      {display.pending && props.local ? (
        <View className="flex-row flex-wrap justify-end gap-2">
          {display.uncertain ? (
            <>
              <Button
                label={gt`Check status`}
                tone="secondary"
                disabled={!display.canRecover || !canRecover}
                onPress={() => void check()}
              />
              {display.canRetry ? (
                <Button label={gt`Retry response`} onPress={() => void retry()} />
              ) : null}
            </>
          ) : (
            <>
              <Button
                label={gt`Decline`}
                tone="secondary"
                disabled={!display.canRespond}
                onPress={() => void answer("decline")}
              />
              <Button
                label={gt`Approve`}
                disabled={!display.canRespond}
                onPress={() => void answer("approve")}
              />
            </>
          )}
        </View>
      ) : null}
      {restoreNote !== null ? (
        <Text accessibilityLiveRegion="polite" className="font-sans text-xs text-foreground-muted">
          {restoreNote}
        </Text>
      ) : null}
      {display.endedUnsent && held?.restorable ? (
        <View className="flex-row justify-end">
          <Button
            label={gt`Put back in composer`}
            tone="secondary"
            loading={restoring}
            onPress={() => void restore()}
          />
        </View>
      ) : null}
    </View>
  );
}

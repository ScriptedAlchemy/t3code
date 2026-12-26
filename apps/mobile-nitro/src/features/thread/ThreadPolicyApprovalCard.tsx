import { useAtomValue } from "@effect/atom-react";
import { createThreadPolicyApprovalCommands } from "@t3tools/client-runtime/rpc/thread-policy-approvals";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  heldApprovalMessageDisplay,
  threadPolicyApprovalDisplay,
} from "@t3tools/client-runtime/thread-policy-approval";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPolicyApproval } from "@t3tools/contracts/threadPolicy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { restoreHeldMessage } from "./restoreHeldMessage.ts";

const commands = createThreadPolicyApprovalCommands(connectionAtomRuntime);
const noHeldMessageAtom = Atom.make(AsyncResult.initial<null, never>());

export function ThreadPolicyApprovalCard({
  threadRef,
  approval,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly approval: ThreadPolicyApproval;
}) {
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const theme = useTheme();
  const permitted = useAtomValue(commands.respond.permissionAtom(environmentId));
  const canRecover = useAtomValue(commands.recover.permissionAtom(environmentId));
  const state = useAtomValue(
    commands.stateAtom({ scope: approval.scope, proposalId: approval.id }),
  );
  const [failed, setFailed] = useState(false);
  const local =
    environmentId === approval.scope.environmentId && threadId === approval.scope.threadId;
  const display = threadPolicyApprovalDisplay({ approval, state, local, permitted, failed }, m);
  const heldResult = useAtomValue(
    display.showsHeldMessage && environmentId === approval.scope.environmentId
      ? commands.messageAtom({
          environmentId,
          input: { scope: approval.scope, proposalId: approval.id },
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
    const note = await restoreHeldMessage(threadRef, {
      ...heldMessage,
      approvalId: approval.id,
    }).then(
      () => m(msg("The message is back in the composer.")),
      (error: unknown) =>
        error instanceof Error ? error.message : m(msg("Could not put the message back.")),
    );
    setRestoring(false);
    setRestoreNote(note);
  };
  const answer = async (decision: "approve" | "decline") => {
    if (!display.canRespond) return;
    const result = await runAtomCommand(appAtomRegistry, commands.respond, {
      environmentId,
      input: {
        scope: approval.scope,
        proposalId: approval.id,
        digest: approval.digest,
        commandId: CommandId.make(randomUUID()),
        decision,
      },
    });
    setFailed(result._tag === "Failure");
  };
  const recover = async (retry: boolean) => {
    if (!state || (retry ? !display.canRetry : !display.canRecover || !canRecover)) return;
    const input = { environmentId, input: state.request };
    const result = retry
      ? await runAtomCommand(appAtomRegistry, commands.respond, input)
      : await runAtomCommand(appAtomRegistry, commands.recover, input);
    setFailed(result._tag === "Failure");
  };
  const actions = display.uncertain
    ? [
        {
          label: m(msg("Check status")),
          disabled: !display.canRecover || !canRecover,
          onPress: () => void recover(false),
        },
        ...(display.canRetry
          ? [
              {
                label: m(msg("Retry response")),
                disabled: false,
                onPress: () => void recover(true),
              },
            ]
          : []),
      ]
    : [
        {
          label: m(msg("Decline")),
          disabled: !display.canRespond,
          onPress: () => void answer("decline"),
        },
        {
          label: m(msg("Approve")),
          disabled: !display.canRespond,
          onPress: () => void answer("approve"),
        },
      ];
  return (
    <View layout={{ gap: 4, padding: 8 }}>
      <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
        {display.label}
      </Text>
      <Text fontSize={14} color={theme.foreground}>
        {approval.summary}
      </Text>
      {held === null ? (
        heldResult._tag === "Failure" ? (
          <Text fontSize={13} color={theme.muted}>
            {m(msg("The message could not be loaded."))}
          </Text>
        ) : null
      ) : (
        <View
          layout={{ gap: 4, padding: 12 }}
          style={{ background: theme.subtle, cornerRadius: 12 }}
        >
          {held.text === "" ? null : (
            <Text fontSize={14} color={theme.foreground}>
              {held.text}
            </Text>
          )}
          {held.attachmentNames.length === 0 ? null : (
            <Text fontSize={13} color={theme.muted}>
              {held.attachmentNames.join("\n")}
            </Text>
          )}
        </View>
      )}
      {display.message === null ? null : (
        <Text fontSize={13} color={theme.muted}>
          {display.message}
        </Text>
      )}
      {display.pending && local ? (
        <View layout={{ flexDirection: "row", gap: 16 }}>
          {actions.map(({ label, ...action }) => (
            <Pressable key={label} {...action} layout={{ minHeight: 44, justifyContent: "center" }}>
              <Text fontSize={14} color={theme.foreground}>
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {restoreNote === null ? null : (
        <Text fontSize={13} color={theme.muted}>
          {restoreNote}
        </Text>
      )}
      {display.endedUnsent && held?.restorable ? (
        <Pressable
          disabled={restoring}
          onPress={() => void restore()}
          layout={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text fontSize={14} color={theme.foreground}>
            {m(msg("Put back in composer"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

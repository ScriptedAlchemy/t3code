import { NO_ENVIRONMENT_ID } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { awaitAtomResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import {
  downloadRewindFiles,
  rewindFileChoice,
  rewindToUserMessage,
  supportsConversationRollback,
  threadRewindTargets,
} from "@t3tools/client-runtime/state/thread-rewind";
import type { ThreadHistoryGapSeam } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, type MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { useMemo, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { assetEnvironment } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShell } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { rewindCopies } from "../../state/rewind-copies";
import { putBackRewindCopy } from "../../state/rewind-put-back";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import {
  useQuietThreadStructure,
  useTimelineVisibleTurnItems,
} from "../../state/use-thread-detail";

const NO_CHECKPOINTS = Atom.make([] as const);
const BUSY_STATUSES = new Set(["preparing", "starting", "queued", "running", "waiting"]);

/**
 * Rewinding a thread to one of its user messages, as web's "Edit from here?" does: the turn count
 * each message rewinds to, and the action that asks which files to restore and then rewinds.
 */
export function useThreadRewind(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly detailRef: ScopedThreadRef | null;
  readonly history: {
    readonly hasMoreHistory: boolean;
    readonly gaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
  } | null;
}) {
  const gt = useGT();
  const { threadRef, detailRef } = input;
  const shell = useThreadShell(threadRef);
  const structure = useQuietThreadStructure(detailRef)?.projection ?? null;
  const visibleTurnItems = useTimelineVisibleTurnItems(detailRef);
  const checkpoints = useAtomValue(
    detailRef === null
      ? NO_CHECKPOINTS
      : environmentThreadDetails.checkpointSummariesAtom(detailRef),
  );
  const environmentId = threadRef?.environmentId ?? null;
  const config = useAtomValue(
    serverEnvironment.configValueAtom(environmentId ?? NO_ENVIRONMENT_ID),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [rewindingMessageId, setRewindingMessageId] = useState<MessageId | null>(null);
  const supported = supportsConversationRollback({
    canOperate,
    providers: config?.providers ?? [],
    providerInstanceId: shell?.runtime?.providerInstanceId ?? shell?.providerInstanceId ?? null,
  });
  const targets = useMemo(
    () =>
      threadRewindTargets({
        structure,
        visibleTurnItems,
        checkpoints,
        hasMoreHistory: input.history?.hasMoreHistory ?? false,
        historyGaps: input.history?.gaps,
        latestRun: shell?.latestRun ?? null,
        runningRunId: shell?.runtime?.activeRunId ?? null,
        supportsConversationRollback: supported,
      }),
    [
      structure,
      visibleTurnItems,
      checkpoints,
      input.history?.hasMoreHistory,
      input.history?.gaps,
      shell?.latestRun,
      shell?.runtime?.activeRunId,
      supported,
    ],
  );

  const run = async (messageId: MessageId, turnCount: number, restoreFiles: boolean) => {
    if (threadRef === null || detailRef === null || shell === null) return;
    const row = visibleTurnItems.find(
      ({ item }) => item.type === "user_message" && item.messageId === messageId,
    );
    if (row?.item.type !== "user_message") return;
    const item = row.item;
    const stateAtom = environmentThreadDetails.stateAtom(detailRef);
    const read = () => Option.getOrNull(appAtomRegistry.get(stateAtom).data);
    setRewindingMessageId(messageId);
    const result = await rewindToUserMessage({
      copies: rewindCopies,
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      message: {
        id: item.messageId,
        text: item.text,
        context: item.context,
        attachments: item.attachments ?? [],
        runId: item.runId,
      },
      turnCount,
      restoreFiles,
      checkpoint: (() => {
        const checkpoint = findRevertCheckpoint(read(), turnCount);
        return checkpoint && { id: checkpoint.id, scopeId: checkpoint.scopeId };
      })(),
      newCommandId: () => CommandId.make(uuidv4()),
      downloadFiles: async () => {
        const connection = Option.getOrNull(
          appAtomRegistry.get(
            environmentSession.preparedConnectionValueAtom(threadRef.environmentId),
          ),
        );
        if (connection === null) throw new Error(gt`The environment is not connected.`);
        return downloadRewindFiles({
          attachments: item.attachments ?? [],
          httpBaseUrl: connection.httpBaseUrl,
          createUrl: async (attachment) => {
            const created = await Effect.runPromise(
              awaitAtomResult(
                appAtomRegistry,
                assetEnvironment.createUrl({
                  environmentId: threadRef.environmentId,
                  input: {
                    resource: {
                      _tag: "attachment",
                      attachmentId: attachment.id,
                      fileName: attachment.name,
                      mimeType: attachment.mimeType,
                    },
                  },
                }),
                { refresh: true },
              ),
            );
            return created.relativeUrl;
          },
          fetch: (url, signal) => fetch(url, { signal }),
          errors: {
            unrestorable: gt`This message has an attachment that cannot be restored.`,
            invalidUrl: gt`The environment returned an invalid attachment URL.`,
            unreadable: (name) => gt`Could not restore attachment: ${name}`,
          },
        });
      },
      revert: ({ commandId, threadId: _threadId, ...rest }) =>
        runAtomCommand(appAtomRegistry, threadEnvironment.revertCheckpoint, {
          environmentId: threadRef.environmentId,
          input: { commandId, threadId: threadRef.threadId, ...rest },
        }),
      read,
      subscribe: (listener) => appAtomRegistry.subscribe(stateAtom, listener),
      putBack: async (copy) => putBackRewindCopy(copy),
      messages: {
        unsaved: (error) =>
          error instanceof Error && error.name === "RewindCopyExists"
            ? gt`This message is already being rewound.`
            : gt`The message could not be saved on this device, so nothing was rewound.`,
        threadChanged: gt`The thread has changed. Select a message to rewind again.`,
        timedOut: gt`Timed out waiting for the thread to rewind.`,
        failed: gt`Failed to revert thread state.`,
      },
    });
    setRewindingMessageId(null);
    if (result.status === "failed") Dialog.alert(gt`Couldn't rewind`, result.error);
    else if (result.status === "rewound") {
      const notes = [
        result.warning,
        result.notice,
        result.unrestored.length > 0
          ? gt`${result.unrestored.join(", ")} had no snapshot from before these turns, so it keeps the changes. Check the uncommitted changes there.`
          : null,
      ].filter((note): note is string => note !== null);
      if (notes.length > 0) Dialog.alert(gt`Rewound`, notes.join("\n\n"));
    }
  };

  /** Asks which files to restore, then rewinds. Refuses, with a reason, what web refuses. */
  const rewind = async (messageId: MessageId) => {
    const turnCount = targets.get(messageId);
    if (turnCount === undefined || threadRef === null || shell === null) return;
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    if (rewindingMessageId !== null) return;
    if (shell.runtime !== null && BUSY_STATUSES.has(shell.runtime.status)) {
      Dialog.alert(
        gt`Couldn't rewind`,
        gt`Interrupt the current turn before reverting checkpoints.`,
      );
      return;
    }
    const files = await rewindFileChoice({
      projection: structure,
      turnCount,
      worktreePath: shell.worktreePath,
      readTaskFolder: async (worktreePath) =>
        (
          await Effect.runPromise(
            awaitAtomResult(
              appAtomRegistry,
              filesystemEnvironment.taskFolder({
                environmentId: threadRef.environmentId,
                input: { worktreePath },
              }),
            ),
          )
        ).taskFolder,
    });
    const confirm = (restoreFiles: boolean) => void run(messageId, turnCount, restoreFiles);
    Dialog.alert(
      gt`Edit from here?`,
      files === "repositories"
        ? gt`Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert repositories too” also undoes your own edits in this thread’s repository worktrees. Files in the project folder itself stay as they are.`
        : gt`Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert files too” also undoes your own edits.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        ...(files === null
          ? []
          : [
              {
                text: files === "repositories" ? gt`Revert repositories too` : gt`Revert files too`,
                style: "destructive" as const,
                onPress: () => confirm(true),
              },
            ]),
        { text: gt`Revert and keep changes`, onPress: () => confirm(false) },
      ],
    );
  };

  return { targets, rewind, rewindingMessageId };
}

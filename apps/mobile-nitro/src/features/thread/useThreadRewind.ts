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
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, type MessageId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { assetEnvironment } from "../../state/assets.ts";
import { filesystemEnvironment } from "../../state/filesystem.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { rewindCopies } from "../../state/rewindCopies.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { showAlert } from "../../ui/uikit.ts";
import { putBackRewindCopy } from "./rewindPutBack.ts";

const BUSY_STATUSES = new Set(["preparing", "starting", "queued", "running", "waiting"]);

/**
 * apps/mobile's useThreadRewind: the turn count each user message rewinds to, and the action that
 * asks which files to restore and then rewinds, as web's "Edit from here?" does.
 */
export function useThreadRewind(threadRef: ScopedThreadRef) {
  const m = useMessages();
  const { environmentId } = threadRef;
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const structure =
    useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef))?.projection ?? null;
  const visibleTurnItems = useAtomValue(
    environmentThreadDetails.isolatedTimelineVisibleTurnItemsAtom(threadRef),
  );
  const checkpoints = useAtomValue(environmentThreadDetails.checkpointSummariesAtom(threadRef));
  const history = useAtomValue(environmentThreadDetails.historyAtom(threadRef));
  const providers = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.providers,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [rewindingMessageId, setRewindingMessageId] = useState<MessageId | null>(null);
  // A native subagent's conversation belongs to its parent, which rewinds it.
  const supported =
    !(shell !== null && isProviderNativeSubagentThread(shell.source)) &&
    supportsConversationRollback({
      canOperate,
      providers: providers ?? [],
      providerInstanceId: shell?.runtime?.providerInstanceId ?? shell?.providerInstanceId ?? null,
    });
  const targets = useMemo(
    () =>
      threadRewindTargets({
        structure,
        visibleTurnItems,
        checkpoints,
        hasMoreHistory: history.hasMoreHistory,
        historyGaps: history.gaps,
        latestRun: shell?.latestRun ?? null,
        runningRunId: shell?.runtime?.activeRunId ?? null,
        supportsConversationRollback: supported,
      }),
    [
      structure,
      visibleTurnItems,
      checkpoints,
      history.hasMoreHistory,
      history.gaps,
      shell?.latestRun,
      shell?.runtime?.activeRunId,
      supported,
    ],
  );

  const run = async (messageId: MessageId, turnCount: number, restoreFiles: boolean) => {
    const row = visibleTurnItems.find(
      ({ item }) => item.type === "user_message" && item.messageId === messageId,
    );
    if (row?.item.type !== "user_message") return;
    const item = row.item;
    const stateAtom = environmentThreadDetails.stateAtom(threadRef);
    const read = () => Option.getOrNull(appAtomRegistry.get(stateAtom).data);
    setRewindingMessageId(messageId);
    const result = await rewindToUserMessage({
      copies: rewindCopies,
      environmentId,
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
      newCommandId: () => CommandId.make(randomUUID()),
      downloadFiles: async () => {
        const connection = Option.getOrNull(
          appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
        );
        if (connection === null) throw new Error(mNow(msg("The environment is not connected.")));
        return downloadRewindFiles({
          attachments: item.attachments ?? [],
          httpBaseUrl: connection.httpBaseUrl,
          createUrl: async (attachment) =>
            (
              await Effect.runPromise(
                awaitAtomResult(
                  appAtomRegistry,
                  assetEnvironment.createUrl({
                    environmentId,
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
              )
            ).relativeUrl,
          fetch: (url, signal) => fetch(url, { signal }),
          errors: {
            unrestorable: mNow(msg("This message has an attachment that cannot be restored.")),
            invalidUrl: mNow(msg("The environment returned an invalid attachment URL.")),
            unreadable: (name) => mNow(msg`Could not restore attachment: ${{ name }}`),
          },
        });
      },
      revert: ({ commandId, threadId: _threadId, ...rest }) =>
        runAtomCommand(appAtomRegistry, threadEnvironment.revertCheckpoint, {
          environmentId,
          input: { commandId, threadId: threadRef.threadId, ...rest },
        }),
      read,
      subscribe: (listener) => appAtomRegistry.subscribe(stateAtom, listener),
      putBack: async (copy) => putBackRewindCopy(copy),
      messages: {
        unsaved: (error) =>
          error instanceof Error && error.name === "RewindCopyExists"
            ? mNow(msg("This message is already being rewound."))
            : mNow(msg("The message could not be saved on this device, so nothing was rewound.")),
        threadChanged: mNow(msg("The thread has changed. Select a message to rewind again.")),
        timedOut: mNow(msg("Timed out waiting for the thread to rewind.")),
        failed: mNow(msg("Failed to revert thread state.")),
      },
    });
    setRewindingMessageId(null);
    if (result.status === "failed") void showAlert(m(msg("Couldn't rewind")), result.error);
    else if (result.status === "rewound") {
      const notes = [
        result.warning,
        result.notice,
        result.unrestored.length > 0
          ? mNow(
              msg`${{ repositories: result.unrestored.join(", ") }} had no snapshot from before these turns, so it keeps the changes. Check the uncommitted changes there.`,
            )
          : null,
      ].filter((note): note is string => note !== null);
      if (notes.length > 0) void showAlert(m(msg("Rewound")), notes.join("\n\n"));
    }
  };

  /** Asks which files to restore, then rewinds. Refuses, with a reason, what web refuses. */
  const rewind = async (messageId: MessageId) => {
    const turnCount = targets.get(messageId);
    if (turnCount === undefined || shell === null || rewindingMessageId !== null) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (shell.runtime !== null && BUSY_STATUSES.has(shell.runtime.status)) {
      void showAlert(
        m(msg("Couldn't rewind")),
        m(msg("Interrupt the current turn before reverting checkpoints.")),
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
              filesystemEnvironment.taskFolder({ environmentId, input: { worktreePath } }),
            ),
          )
        ).taskFolder,
    });
    const keep = { title: m(msg("Revert and keep changes")), style: "default" as const };
    const actions = [
      { title: m(msg("Cancel")), style: "cancel" as const },
      ...(files === null
        ? []
        : [
            {
              title:
                files === "repositories"
                  ? m(msg("Revert repositories too"))
                  : m(msg("Revert files too")),
              style: "destructive" as const,
            },
          ]),
      keep,
    ];
    const chosen = await showAlert(
      m(msg("Edit from here?")),
      files === "repositories"
        ? m(
            msg(
              "Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert repositories too” also undoes your own edits in this thread’s repository worktrees. Files in the project folder itself stay as they are.",
            ),
          )
        : m(
            msg(
              "Rewind chat to before this message. Your prompt and attachments return to the composer. “Revert files too” also undoes your own edits.",
            ),
          ),
      actions,
    );
    const action = actions[chosen];
    if (action === undefined || action.style === "cancel") return;
    await run(messageId, turnCount, action !== keep);
  };

  return { targets, rewind, rewindingMessageId };
}

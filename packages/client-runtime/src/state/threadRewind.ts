import type { CommandId, MessageId, RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  findProviderHandoffAtRewindBoundary,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts/orchestrationV2";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import * as Base64 from "effect/encoding/Base64";
import * as Schema from "effect/Schema";

import { resolveAssetUrl } from "./assetUrlMinter.ts";
import type { NativeRewindCopy, NativeRewindFile } from "./rewindCopies.ts";
import type { ThreadOutline, ThreadStructure } from "./models.ts";
import {
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "./runtime.ts";
import { findRevertCheckpoint, type ThreadCheckpointSummary } from "./threadCheckpoints.ts";
import { rewindFileRestore } from "./threadRepositories.ts";
import {
  afterRewindCopySave,
  keepsRewindCopy,
  mayStartRewind,
  rewindReply,
} from "./threadRewindRules.ts";
import type { ThreadHistoryGapSeam } from "./threadHistoryMerge.ts";
import {
  turnItemIsWithdrawnReply,
  turnItemIsWorkspacePreparation,
} from "./turnItemPresentation.ts";

/** Whether the thread's first turn can be rewound to, with every local run in view. */
export function hasThreadStartCheckpoint(
  projection: ThreadStructure | null,
  hasMoreHistory: boolean,
) {
  if (!projection || !findRevertCheckpoint(projection, 0)) return false;
  // The current fork's marker separates the paged parent prefix from all local runs.
  return (
    !hasMoreHistory ||
    projection.visibleTurnItems.some(
      (row) =>
        row.visibility === "synthetic" &&
        row.item.type === "fork" &&
        row.item.targetThreadId === projection.thread.id,
    )
  );
}

/** A visible predecessor pins a rewind through its provider turn or the first destination handoff. */
export function deriveAvailableRevertTurnCounts(projection: ThreadOutline | null) {
  const available = new Map<RunId | null, number>();
  const providerThread = projection?.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (
    !providerThread?.providerSessionId ||
    providerThread.providerInstanceId !== projection?.thread.modelSelection.instanceId
  )
    return available;
  available.set(null, 0);
  const captured = new Set(
    projection.checkpoints.flatMap((checkpoint) =>
      checkpoint.runId !== null &&
      checkpoint.appRunOrdinal !== null &&
      checkpoint.status !== "stale"
        ? [checkpoint.runId]
        : [],
    ),
  );
  const attemptsById = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const providerTurnsById = new Map<
    OrchestrationV2ProviderTurn["id"],
    OrchestrationV2ProviderTurn
  >();
  const latestTurnByAttempt = new Map<RunAttemptId, OrchestrationV2ProviderTurn>();
  for (const turn of projection.providerTurns) {
    providerTurnsById.set(turn.id, turn);
    if (turn.runAttemptId === null) continue;
    const latest = latestTurnByAttempt.get(turn.runAttemptId);
    if (latest === undefined || turn.ordinal > latest.ordinal) {
      latestTurnByAttempt.set(turn.runAttemptId, turn);
    }
  }
  for (const run of projection.runs) {
    if (
      providerThread.firstRunOrdinal === run.ordinal + 1 &&
      findProviderHandoffAtRewindBoundary(providerThread, run, projection.contextHandoffs)?.delivery
        ?.status === "inline" &&
      findRevertCheckpoint(projection, run.ordinal)?.conversationOnly
    ) {
      available.set(run.id, run.ordinal);
    }
    // A provider rewind can leave checkpoints without snapshots marked as missing.
    if (run.status === "rolled_back") continue;
    if (run.activeAttemptId === null || !captured.has(run.id)) continue;
    const attempt = attemptsById.get(run.activeAttemptId);
    const providerTurn =
      latestTurnByAttempt.get(run.activeAttemptId) ??
      (attempt?.providerTurnId == null ? undefined : providerTurnsById.get(attempt.providerTurnId));
    // A ready file checkpoint alone cannot restore the provider conversation.
    if (providerTurn?.providerThreadId === providerThread.id) available.set(run.id, run.ordinal);
  }
  return available;
}

/**
 * One timeline row as the rewind rule reads it. Each client maps its own rows: a message or a
 * notification that belongs to a run, with the user message's id and intent when it is one.
 */
export interface RewindTimelineItem {
  /** Inherited history belongs to the source thread, not this thread's checkpoint scope. */
  readonly inherited: boolean;
  readonly ordinal: number | undefined;
  readonly runId: RunId | null;
  readonly userMessage?: {
    readonly id: MessageId;
    readonly inputIntent?: OrchestrationV2UserMessageInputIntent | undefined;
  };
}

/**
 * The rewind rule's rows from a thread's visible turn items, skipping what a timeline never shows:
 * workspace preparation, checkpoints, withdrawn replies, pending queued turns and answers folded
 * into their question. Web's timeline rows give the same rows; native clients read these.
 */
export function* rewindItemsFromTurnItems(
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): Generator<RewindTimelineItem> {
  // An answer that started a later run stays a normal message at that run's position.
  const foldedAnswerRunIdByMessageId = new Map<string, RunId | null>(
    visibleTurnItems.flatMap(({ item }) =>
      item.type === "user_input_request" && item.questionAnswer
        ? [[`async-answer:${item.questionAnswer.requestId}`, item.runId] as const]
        : [],
    ),
  );
  for (const row of visibleTurnItems) {
    const { item } = row;
    if (turnItemIsWorkspacePreparation(item) && !item.deferredWork) continue;
    if (item.type === "checkpoint" || turnItemIsWithdrawnReply(item)) continue;
    if (item.type === "user_message") {
      if (item.inputIntent === "queued_turn" && item.status === "pending") continue;
      if (foldedAnswerRunIdByMessageId.get(item.messageId) === item.runId) continue;
    }
    const counts =
      item.type === "user_message" ||
      item.type === "assistant_message" ||
      item.type === "notification";
    yield {
      inherited: row.visibility === "inherited",
      ordinal: item.ordinal,
      runId: counts ? item.runId : null,
      ...(item.type === "user_message" && {
        userMessage: { id: item.messageId, inputIntent: item.inputIntent },
      }),
    };
  }
}

// A missing or failed snapshot (no git, a side chat, a capture error) still pins a
// conversation position; only restoring files needs a ready one.
function isRewindableCheckpoint(checkpoint: Pick<OrchestrationV2Checkpoint, "status">) {
  return checkpoint.status !== "stale";
}

/**
 * The turn count each user message rewinds to. Run ordinals keep increasing after a rewind;
 * a captain's hidden local runs can raise the target established by the visible timeline.
 */
export function deriveRevertTurnCounts(input: {
  readonly items: Iterable<RewindTimelineItem>;
  readonly checkpoints: ReadonlyArray<ThreadCheckpointSummary>;
  readonly historyGaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
  readonly threadStartCheckpointAvailable: boolean;
  readonly availableRevertTurnCounts?: ReadonlyMap<RunId | null, number> | undefined;
  readonly unsettledRunId?: RunId | null | undefined;
}): Map<MessageId, number> {
  const turnCountByRunId =
    input.availableRevertTurnCounts ??
    new Map(
      input.checkpoints
        .filter(isRewindableCheckpoint)
        .map((checkpoint) => [checkpoint.runId, checkpoint.checkpointTurnCount]),
    );
  // A captain's chat omits turns started by its threads. Editing must preserve those runs.
  const turnCountBefore = new Map<RunId, number>();
  let before = 0;
  for (const { runId } of [...input.checkpoints].sort(
    (a, b) => a.checkpointTurnCount - b.checkpointTurnCount,
  )) {
    turnCountBefore.set(runId, before);
    before = turnCountByRunId.get(runId) ?? before;
  }
  const targetByRunId = new Map<RunId, number | undefined>();
  const byUserMessageId = new Map<MessageId, number>();
  const historyGaps = input.historyGaps ?? [];
  let nextGap = 0;
  let previousRunId: RunId | null = null;
  for (const item of input.items) {
    if (item.inherited) continue;
    const { ordinal } = item;
    if (
      ordinal !== undefined &&
      nextGap < historyGaps.length &&
      ordinal >= historyGaps[nextGap]!.ordinal
    ) {
      while (nextGap < historyGaps.length && ordinal >= historyGaps[nextGap]!.ordinal) nextGap += 1;
      previousRunId = null;
      targetByRunId.clear();
    }
    const { runId } = item;
    if (runId == null) continue;
    if (!targetByRunId.has(runId)) {
      targetByRunId.set(
        runId,
        previousRunId === null
          ? nextGap === 0 &&
            input.threadStartCheckpointAvailable &&
            (input.availableRevertTurnCounts?.has(null) ?? true)
            ? 0
            : undefined
          : turnCountByRunId.get(previousRunId),
      );
      previousRunId = runId;
    }
    const message = item.userMessage;
    if (message === undefined || runId === input.unsettledRunId) continue;
    if (message.inputIntent !== "turn_start" && message.inputIntent !== "queued_turn") continue;
    const target = targetByRunId.get(runId);
    if (target !== undefined)
      byUserMessageId.set(message.id, Math.max(target, turnCountBefore.get(runId) ?? 0));
  }
  return byUserMessageId;
}

/** A run that has not settled yet, which a rewind never targets. */
export function unsettledRunId(
  latestRun: {
    readonly runId: RunId;
    readonly completedAt: unknown;
    readonly status: string;
  } | null,
  runningRunId: RunId | null = null,
): RunId | null {
  if (runningRunId !== null) return runningRunId;
  if (!latestRun) return null;
  const isSettled =
    latestRun.completedAt !== null &&
    latestRun.status !== "running" &&
    latestRun.status !== "starting" &&
    latestRun.status !== "waiting";
  return isSettled ? null : latestRun.runId;
}

/**
 * The turn count each user message of a thread rewinds to, from what a client holds of it, as web's
 * timeline derives it. Empty when the thread's provider cannot roll its conversation back.
 */
export function threadRewindTargets(input: {
  readonly structure: ThreadStructure | null;
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly checkpoints: ReadonlyArray<ThreadCheckpointSummary>;
  readonly hasMoreHistory: boolean;
  readonly historyGaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
  readonly latestRun: Parameters<typeof unsettledRunId>[0];
  readonly runningRunId: RunId | null;
  readonly supportsConversationRollback: boolean;
}): ReadonlyMap<MessageId, number> {
  if (!input.supportsConversationRollback) return new Map();
  return deriveRevertTurnCounts({
    items: rewindItemsFromTurnItems(input.visibleTurnItems),
    checkpoints: input.checkpoints,
    historyGaps: input.historyGaps?.length ? input.historyGaps : undefined,
    threadStartCheckpointAvailable: hasThreadStartCheckpoint(input.structure, input.hasMoreHistory),
    availableRevertTurnCounts: deriveAvailableRevertTurnCounts(input.structure),
    unsettledRunId: unsettledRunId(input.latestRun, input.runningRunId),
  });
}

/** Whether the provider a thread runs on can roll its conversation back, as web decides it. */
export function supportsConversationRollback(input: {
  readonly canOperate: boolean;
  readonly providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly supportsConversationRollback?: boolean | undefined;
  }>;
  readonly providerInstanceId: string | null;
}): boolean {
  const provider = input.providers.find((each) => each.instanceId === input.providerInstanceId);
  return (
    input.canOperate && provider !== undefined && provider.supportsConversationRollback !== false
  );
}

/**
 * What a rewind to `turnCount` can also restore on disk, as web's confirm offers it: "files", a
 * thread's "repositories", or null for the conversation only. The server refuses file restore
 * outside an isolated worktree, and only a missing snapshot needs the task folder, read then.
 */
export async function rewindFileChoice(input: {
  readonly projection: ThreadStructure | null;
  readonly turnCount: number;
  readonly worktreePath: string | null;
  readonly readTaskFolder: (
    worktreePath: string,
  ) => Promise<{ readonly projectIsWorktree: boolean } | null>;
}): Promise<"files" | "repositories" | null> {
  const { projection, worktreePath } = input;
  if (projection === null || worktreePath === null) return null;
  const checkpoint = findRevertCheckpoint(projection, input.turnCount);
  const taskFolder =
    checkpoint?.status === "missing"
      ? await input.readTaskFolder(worktreePath).catch(() => null)
      : undefined;
  return rewindFileRestore({ projection, checkpoint, taskFolder });
}

/** Whether a run of the thread is rolled back. */
export function isRunRolledBack(projection: ThreadStructure | null, runId: RunId | null): boolean {
  return projection?.runs.some((run) => run.id === runId && run.status === "rolled_back") === true;
}

/** The server took a rewind and then reported that it failed for good. */
export class RewindFailedError extends Schema.TaggedError<RewindFailedError>()(
  "RewindFailedError",
  { message: Schema.String },
) {}
export const isRewindFailedError = Schema.is(RewindFailedError);

/** The thread no longer has a settled run after the chosen message, so there is nothing to rewind. */
export class RewindThreadChangedError extends Schema.TaggedError<RewindThreadChangedError>()(
  "RewindThreadChangedError",
  {},
) {}
export const isRewindThreadChangedError = Schema.is(RewindThreadChangedError);

/**
 * Asks for a rewind and waits until the thread shows it. Resolves with the repositories it left
 * alone, or null when time ran out with no answer, so the rewind may still go through. Rejects
 * with `RewindThreadChangedError` before asking when there is nothing to rewind, with
 * `RewindFailedError` when the server reports the rewind failed, or with `revert`'s refusal.
 */
export async function waitForThreadRewind(input: {
  readonly read: () => ThreadStructure | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly turnCount: number;
  readonly requestId: CommandId;
  readonly revert: () => Promise<void>;
  readonly timeoutMs?: number;
}): Promise<ReadonlyArray<string> | null> {
  const { read, turnCount, requestId } = input;
  const initial = read();
  const providerThreadId = initial?.thread.activeProviderThreadId;
  const initialProviderThread = initial?.providerThreads.find(
    (providerThread) => providerThread.id === providerThreadId,
  );
  const initialProviderThreadIds = new Set(initial?.providerThreads.map((thread) => thread.id));
  // Paging can omit the source run. Rollback commits the entire settled suffix atomically.
  const witness = initial?.runs.reduce<(typeof initial.runs)[number] | undefined>((latest, run) => {
    if (
      run.ordinal <= turnCount ||
      (run.status !== "completed" &&
        run.status !== "interrupted" &&
        run.status !== "failed" &&
        run.status !== "cancelled")
    )
      return latest;
    return latest === undefined || run.ordinal > latest.ordinal ? run : latest;
  }, undefined);
  if (witness === undefined) throw new RewindThreadChangedError();
  return new Promise<ReadonlyArray<string> | null>((resolve, reject) => {
    let settled = false;
    let accepted = false;
    let unsubscribe = () => {};
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) globalThis.clearTimeout(timeout);
      unsubscribe();
      if (error !== undefined) return reject(error);
      const unrestored = read()?.thread.rollbackUnrestored;
      resolve(unrestored?.requestId === requestId ? unrestored.repositories : []);
    };
    const inspect = () => {
      const thread = read();
      if (!thread) return;
      const failure = thread.thread.rollbackFailure;
      if (failure?.requestId === requestId) {
        finish(new RewindFailedError({ message: failure.message }));
        return;
      }
      if (
        accepted &&
        thread.providerThreads.some(
          (providerThread) =>
            (providerThread.id === providerThreadId ||
              // Claude resets to a fresh root session when rewinding to thread start.
              ((turnCount === 0 || initialProviderThread?.firstRunOrdinal === turnCount + 1) &&
                providerThread.ownerNodeId === null &&
                providerThread.appThreadId === initial?.thread.id &&
                providerThread.providerInstanceId === initialProviderThread?.providerInstanceId &&
                !initialProviderThreadIds.has(providerThread.id))) &&
            providerThread.lastRunOrdinal === (turnCount === 0 ? null : turnCount),
        ) &&
        thread.runs.some((run) => run.id === witness.id && run.status === "rolled_back")
      )
        finish();
    };
    unsubscribe = input.subscribe(inspect);
    // oxlint-disable-next-line effecttsgo/global-timers -- a promise the clients' plain callbacks await, outside an Effect runtime
    timeout = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubscribe();
      resolve(null);
    }, input.timeoutMs ?? 120_000);
    Promise.resolve()
      .then(input.revert)
      .then(() => {
        accepted = true;
        inspect();
      }, finish);
  });
}

/**
 * Reads a message's attachments from the environment, in the message's order, as a rewind copy
 * holds them. Rejects with `unrestorable` for an attachment that is not an image or a file.
 */
export async function downloadRewindFiles(input: {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly httpBaseUrl: string;
  readonly createUrl: (attachment: {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
  }) => Promise<string>;
  readonly fetch: (url: string, signal: AbortSignal) => Promise<Response>;
  readonly errors: {
    readonly unrestorable: string;
    readonly invalidUrl: string;
    readonly unreadable: (name: string) => string;
  };
}): Promise<ReadonlyArray<NativeRewindFile>> {
  return Promise.all(
    input.attachments.map(async (attachment) => {
      if (attachment.type !== "image" && attachment.type !== "file")
        throw new Error(input.errors.unrestorable);
      const relativeUrl = await input.createUrl({
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
      });
      const url = resolveAssetUrl(input.httpBaseUrl, relativeUrl);
      if (url === null) throw new Error(input.errors.invalidUrl);
      const response = await input.fetch(url, AbortSignal.timeout(30_000));
      if (!response.ok) throw new Error(input.errors.unreadable(attachment.name));
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { name: attachment.name, type: attachment.mimeType, base64: Base64.encode(bytes) };
    }),
  );
}

/** What a native client's rewind copy store does, as each app's `rewindCopies` provides it. */
export interface RewindCopySaver<Copy> {
  readonly erasures: () => number;
  readonly hold: (commandId: CommandId, held: boolean) => void;
  /** Resolves only once the copy, attachments included, is completely persisted. */
  readonly save: (copy: Copy, since: number) => Promise<void>;
  readonly remove: (commandId: CommandId) => Promise<void>;
}

export type NativeRewindResult =
  /** The message went back into the composer, or onto a card when the composer had no room. */
  | {
      readonly status: "rewound";
      /** Why the message could not go back into the composer; its card then offers it. */
      readonly notice: string | null;
      /** Repositories without a snapshot from before these turns, which keep their changes. */
      readonly unrestored: ReadonlyArray<string>;
      /** Set when the server's answer was lost or did not come in time; the copy stays. */
      readonly warning: string | null;
    }
  | { readonly status: "failed"; readonly error: string }
  /** This thread is already rewinding; nothing was asked. */
  | { readonly status: "busy" };

const rewindingThreads = new Set<string>();

const isDispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);

/**
 * A failure the server's orchestrator raised for the command, as the RPC relays it: by name, since
 * the cause's tag does not survive the wire. A policy refusal is the server declining, not failing.
 */
function isServerDispatchFailure(error: unknown): boolean {
  return (
    isDispatchCommandError(error) &&
    error.policyRefusal === undefined &&
    (!(error.cause instanceof Error) || error.cause.name === "OrchestratorDispatchError")
  );
}

/**
 * A native client's rewind to a user message. The whole message is saved in host storage before
 * the server is asked, and removed only when the server refused, so nothing is lost. One command
 * id per rewind and one rewind per thread at a time, so a second tap sends nothing.
 */
export async function rewindToUserMessage(input: {
  readonly copies: RewindCopySaver<NativeRewindCopy>;
  readonly environmentId: string;
  readonly threadId: string;
  readonly message: {
    readonly id: MessageId;
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly runId: RunId | null;
  };
  readonly turnCount: number;
  readonly restoreFiles: boolean;
  readonly checkpoint: { readonly id: string; readonly scopeId: string } | undefined;
  readonly newCommandId: () => CommandId;
  readonly downloadFiles: () => Promise<ReadonlyArray<NativeRewindFile>>;
  readonly revert: (input: {
    readonly commandId: CommandId;
    readonly threadId: string;
    readonly turnCount: number;
    readonly restoreFiles: boolean;
    readonly checkpointId?: string;
    readonly scopeId?: string;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly read: () => ThreadStructure | null;
  readonly subscribe: (listener: () => void) => () => void;
  /** Puts the copy back in the composer: null once done, or the error to show. */
  readonly putBack: (copy: NativeRewindCopy) => Promise<string | null>;
  readonly messages: {
    readonly unsaved: (error: unknown) => string;
    readonly threadChanged: string;
    readonly timedOut: string;
    readonly failed: string;
  };
  readonly timeoutMs?: number;
}): Promise<NativeRewindResult> {
  const threadKey = `${input.environmentId}:${input.threadId}`;
  if (!mayStartRewind(rewindingThreads, threadKey)) return { status: "busy" };
  rewindingThreads.add(threadKey);
  // Taken before anything is prepared, so data erased meanwhile does not come back with it.
  const since = input.copies.erasures();
  /** The saved copy's command id, once a complete copy is in host storage. */
  let savedId: CommandId | null = null;
  // Until the server is asked, nothing can have been rewound.
  let wasRefused = true;
  try {
    const files = await input.downloadFiles();
    const { message } = input;
    const commandId = input.newCommandId();
    const saving: NativeRewindCopy = {
      commandId,
      environmentId: input.environmentId,
      threadId: input.threadId,
      message: {
        approvalId: `rewind:${message.id}`,
        text: message.text,
        ...(message.context && { context: message.context }),
        attachments: message.attachments,
      } as NativeRewindCopy["message"],
      files,
    };
    input.copies.hold(commandId, true);
    let saveError: unknown = null;
    const saved = await input.copies.save(saving, since).then(
      () => true,
      (error: unknown) => {
        saveError = error;
        return false;
      },
    );
    if (afterRewindCopySave(saved) === "abort") {
      input.copies.hold(commandId, false);
      return { status: "failed", error: input.messages.unsaved(saveError) };
    }
    savedId = commandId;
    let lostReply: string | null = null;
    const unrestored = await waitForThreadRewind({
      read: input.read,
      subscribe: input.subscribe,
      turnCount: input.turnCount,
      requestId: commandId,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      revert: async () => {
        wasRefused = false;
        const result = await input.revert({
          commandId,
          threadId: input.threadId,
          turnCount: input.turnCount,
          restoreFiles: input.restoreFiles,
          ...(input.checkpoint === undefined
            ? {}
            : { checkpointId: input.checkpoint.id, scopeId: input.checkpoint.scopeId }),
        });
        const reply = rewindReply({
          succeeded: result._tag === "Success",
          outcomeUnknown: isAtomCommandOutcomeUnknown(result),
          definite:
            result._tag === "Failure" &&
            result.cause.reasons.every((reason) => reason._tag === "Fail"),
          serverDispatchFailed:
            result._tag === "Failure" && isServerDispatchFailure(squashAtomCommandFailure(result)),
        });
        // Only a refusal says nothing was rewound. A lost reply does not end the wait.
        wasRefused = !keepsRewindCopy(reply);
        if (result._tag === "Success") return;
        const failure = squashAtomCommandFailure(result);
        if (reply === "lost")
          lostReply = failure instanceof Error ? failure.message : input.messages.failed;
        throw failure;
      },
    }).catch((error: unknown) => {
      if (lostReply !== null) return null;
      // The server accepted the request and then reported that it failed for good.
      if (isRewindFailedError(error)) wasRefused = !isRunRolledBack(input.read(), message.runId);
      throw error;
    });
    wasRefused = false;
    // On failure the copy stays, and shows as a card to use or discard.
    const notice = await input.putBack(saving);
    input.copies.hold(commandId, false);
    return {
      status: "rewound",
      notice,
      unrestored: unrestored ?? [],
      warning: unrestored === null ? (lostReply ?? input.messages.timedOut) : null,
    };
  } catch (error) {
    if (savedId !== null) {
      if (wasRefused) await input.copies.remove(savedId).catch(() => undefined);
      input.copies.hold(savedId, false);
    }
    return {
      status: "failed",
      error: isRewindThreadChangedError(error)
        ? input.messages.threadChanged
        : error instanceof Error
          ? error.message
          : input.messages.failed,
    };
  } finally {
    rewindingThreads.delete(threadKey);
  }
}

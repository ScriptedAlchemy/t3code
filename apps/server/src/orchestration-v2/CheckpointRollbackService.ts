import {
  CheckpointId,
  CheckpointScopeId,
  ProviderThreadId,
  type RunAttemptId,
  ThreadId,
  type CommandId,
} from "@t3tools/contracts/baseSchemas";
import {
  isIntermediateCheckpointBaseline,
  latestProviderTurnForAttempt,
  repositoryRewindCheckpoint,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { addSavedCheckout } from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import { isRecoverySummary, ranInLostSession } from "./ContextHandoffService.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointRestoreError, CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "restore-after-rewind",
      "shared-workspace",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "restore-after-rewind":
        return "The conversation was rewound, but the files could not be restored. Retry the rewind to restore the files.";
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);
const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

/**
 * The message clients see when a rollback fails. Failures the user can act on
 * keep their own explanation; other reasons carry internal ids or raw Git
 * output, so they fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (error.reason === "shared-workspace") return error.message;
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  if (isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL) {
    return error.reason === "restore-after-rewind"
      ? `The conversation was rewound, but the files could not be restored. ${GIT_INDEX_LOCKED_DETAIL}`
      : GIT_INDEX_LOCKED_DETAIL;
  }
  return error.reason === "restore-after-rewind" ? error.message : ROLLBACK_FAILED_MESSAGE;
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
    readonly requestedAt?: DateTime.Utc;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

    const attemptsInLostSessions = Effect.fn(
      "orchestrationV2.checkpointRollback.attemptsInLostSessions",
    )(function* (threadId: ThreadId, providerThread: OrchestrationV2ProviderThread) {
      const { contextHandoffs } = yield* projections.getThreadRecords(threadId, [
        "contextHandoffs",
      ]);
      const summaries = contextHandoffs.filter(isRecoverySummary);
      if (summaries.length === 0) return new Set<RunAttemptId>();
      const { runs, attempts, contextTransfers } = yield* projections.getThreadRecords(threadId, [
        "runs",
        "attempts",
        "contextTransfers",
      ]);
      const ordinals = new Map(runs.map((run) => [run.id, run.ordinal]));
      const transfers = new Map(contextTransfers.map((transfer) => [transfer.id, transfer]));
      const deferredDestinations = new Map<ProviderThreadId, Set<string>>();
      for (const summary of summaries) {
        if (
          summary.status !== "ready" ||
          summary.delivery !== undefined ||
          summary.transferId == null
        )
          continue;
        const resolution = transfers.get(summary.transferId)?.resolution;
        if (resolution?.strategy !== "portable_context") continue;
        const destination = resolution.recovery?.nativeThreadId;
        if (destination == null) continue;
        const nativeIds = deferredDestinations.get(summary.toProviderThreadId) ?? new Set<string>();
        nativeIds.add(destination);
        deferredDestinations.set(summary.toProviderThreadId, nativeIds);
      }
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      return new Set(
        attempts
          .filter(
            (attempt) =>
              // A slash command may have reached an earlier session before it received its history.
              !(
                attempt.nativeThreadId !== undefined &&
                deferredDestinations.get(attempt.providerThreadId)?.has(attempt.nativeThreadId)
              ) && ranInLostSession(attempt, ordinals.get(attempt.runId) ?? 0, nativeId, summaries),
          )
          .map((attempt) => attempt.id),
      );
    });

    // Merges `from` into `to` by renaming; an entry `to` already has stays as it is there.
    const moveMissingEntries = Effect.fn("orchestrationV2.checkpointRollback.moveMissingEntries")(
      function* (from: string, to: string) {
        const pending = [{ from, to }];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
          for (const { name, type } of yield* fileSystem.readDirectoryEntries(next.from)) {
            const source = path.join(next.from, name);
            const target = path.join(next.to, name);
            if (!(yield* fileSystem.exists(target))) {
              yield* fileSystem.rename(source, target);
            } else if (
              (type === "Directory" || type === "Unknown") &&
              (yield* fileSystem.lstat(source)).type === "Directory" &&
              (yield* fileSystem.lstat(target)).type === "Directory"
            ) {
              pending.push({ from: source, to: target });
            }
          }
        }
      },
    );

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
      readonly requestId?: CommandId;
      readonly requestedAt?: DateTime.Utc;
    }) {
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      if (context.thread.deletedAt !== null) return;
      if (context.hasActiveRun === true) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback } = context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      let targetSessionLost = false;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        (checkpoint.status !== "ready" &&
          !(checkpoint.status === "error" && !restoreFiles) &&
          !(checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder)))
      ) {
        return yield* invalidTarget();
      }
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const intermediateBaseline = isIntermediateCheckpointBaseline(checkpoint);
      const rewindHandoff = context.rewindHandoff;
      if (intermediateBaseline && (restoreFiles || rewindHandoff?.delivery?.status !== "inline")) {
        return yield* invalidTarget();
      }
      const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
      // Providers that cannot truncate already start a fresh session on every rewind.
      const lostAttemptIds =
        context.providerSession?.capabilities.checkpointing.providerCanRollbackConversation ===
        false
          ? new Set<RunAttemptId>()
          : yield* attemptsInLostSessions(input.threadId, providerThread);
      let rollbackTarget: ProviderAdapter.ProviderAdapterRollbackTarget;
      if (targetOrdinal === 0 || intermediateBaseline) {
        rollbackTarget = {
          type: "thread_start",
          checkpointId: checkpoint.id,
          appRunOrdinal: 0,
        };
      } else {
        const targetTurn =
          latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
          context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
        if (
          targetAttempt === undefined ||
          targetTurn === undefined ||
          targetTurn.providerThreadId !== providerThread.id
        ) {
          return yield* new CheckpointRollbackExecutionError({
            reason: "provider-turn-unavailable",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
          });
        }
        const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
          providerThreadId: providerThread.id,
          providerTurnId: targetTurn.id,
          attemptId: targetAttempt.id,
        });
        const message =
          attempt === undefined
            ? undefined
            : yield* projections.getRunMessage(input.threadId, attempt.runId);
        targetSessionLost = lostAttemptIds.has(targetAttempt.id);
        rollbackTarget = targetSessionLost
          ? { type: "thread_start", checkpointId: checkpoint.id, appRunOrdinal: 0 }
          : {
              type: "provider_turn",
              checkpointId: checkpoint.id,
              appRunOrdinal: targetOrdinal,
              providerTurn: targetTurn,
              ...(message === undefined ? {} : { message }),
            };
      }

      const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });

      let rollbackCommitted = false;
      let replacingLeftover = false;
      const restoredHeads: Array<Parameters<typeof gitWorkflow.forgetWorktreeHead>[0]> = [];
      yield* Effect.addFinalizer((exit) => {
        // When the original folder goes back, a retry still needs the saved branch or commit.
        if (replacingLeftover && Exit.isFailure(exit) && !rollbackCommitted) return Effect.void;
        return Effect.forEach(restoredHeads, gitWorkflow.forgetWorktreeHead, {
          discard: true,
        }).pipe(Effect.ignore({ log: true }));
      });
      const expectedDriver = providerThread.nativeThreadRef?.driver ?? providerThread.driver;
      // Recreating a checkout renames and removes files, so a provider that cannot open
      // this thread (a retired adapter, or its instance id now another driver's) stops first.
      const ensureProviderCanOpen = sessions.checkCompatible({
        providerSessionId: providerThread.providerSessionId,
        instanceId: context.thread.modelSelection.instanceId,
        expectedDriver,
      });

      const recreateCheckout = Effect.fnUntraced(function* (checkout: {
        readonly cwd: string;
        readonly worktreePath: string;
        readonly branch: string;
      }) {
        const { cwd, worktreePath: checkoutPath, branch: refName } = checkout;
        // The restore that follows needs index.lock.
        const options = { refreshIndexBeforeReturning: true };
        yield* gitWorkflow.pruneWorktrees({ cwd, path: checkoutPath, branch: refName });
        const saved = yield* addSavedCheckout(gitWorkflow, checkout, options);
        if (saved !== null) restoredHeads.push({ cwd, saved });
        else yield* gitWorkflow.createWorktree({ cwd, refName, path: checkoutPath }, options);
      });

      if (taskFolder !== null && branch != null) {
        yield* ensureProviderCanOpen;
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
          recreate: ({ repositoryPath, worktreePath: checkoutPath }) =>
            recreateCheckout({ cwd: repositoryPath, worktreePath: checkoutPath, branch }),
        });
      } else if (worktreePath != null && branch != null) {
        // Recreated only where the server would have made it, as turn start does.
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* fileSystem.exists(path.join(worktreePath, ".git")));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          yield* ensureProviderCanOpen;
          const project = yield* projects.get(context.thread.projectId);
          if (Option.isSome(project)) {
            const recreate = recreateCheckout({
              cwd: project.value.workspaceRoot,
              worktreePath,
              branch,
            });
            if (leftover) {
              if (!(yield* isolated)) return yield* sharedWorkspace();
              replacingLeftover = true;
              // Keep the original folder until the completed rollback is recorded.
              yield* Effect.acquireRelease(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".t3-replaced-",
                  });
                  yield* fileSystem.rename(worktreePath, path.join(aside, "folder"));
                  return aside;
                }),
                (aside, exit) =>
                  (Exit.isSuccess(exit) || rollbackCommitted
                    ? moveMissingEntries(path.join(aside, "folder"), worktreePath)
                    : fileSystem
                        .remove(worktreePath, { recursive: true, force: true })
                        .pipe(
                          Effect.andThen(
                            fileSystem.rename(path.join(aside, "folder"), worktreePath),
                          ),
                        )
                  ).pipe(
                    Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
                    Effect.catchCause((cause) =>
                      Effect.logWarning("Edit from here left a worktree folder set aside", {
                        worktreePath,
                        setAside: path.join(aside, "folder"),
                        cause,
                      }),
                    ),
                  ),
              );
              yield* recreate;
            } else {
              yield* recreate;
            }
          }
        }
      }

      if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();

      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      // Outside a task folder these are the worktree's submodules. They restore with the worktree,
      // from its checkpoint: their own snapshots have gaps, and go when the worktree is removed.
      const readable = restoreFiles
        ? yield* checkpoints.repositoryScopesIfReadable({
            rootScope: scope,
            projectId: context.thread.projectId,
            worktreePath,
          })
        : [];
      // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
      if (readable === null) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      }
      const repositories = readable;
      const recorded =
        repositories.length === 0
          ? []
          : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
      const ownTargets = taskFolder === null ? [] : repositories;
      const repositoryTargets = ownTargets.flatMap((repository) => {
        const target = repositoryRewindCheckpoint(
          recorded.filter((candidate) => candidate.scopeId === repository.id),
          targetOrdinal,
        );
        return target === null ? [] : [{ scope: repository, checkpoint: target }];
      });
      // Changed by a discarded run, with no snapshot of how it was before: left as it is.
      const changedWithoutTarget = repositories.filter(
        (repository) =>
          !repositoryTargets.some((target) => target.scope.id === repository.id) &&
          recorded.some(
            (candidate) =>
              candidate.scopeId === repository.id &&
              candidate.ordinalWithinScope > targetOrdinal &&
              candidate.status !== "stale" &&
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      const restoredWithWorktree =
        taskFolder !== null
          ? []
          : yield* Effect.filter(changedWithoutTarget, (submodule) =>
              checkpoints.hasSnapshot({ cwd: submodule.cwd, checkpointRef: checkpoint.ref }),
            );
      const unrestorable = changedWithoutTarget.filter(
        (repository) => !restoredWithWorktree.includes(repository),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles && restoreTargets.length === 0) return yield* invalidTarget();
      // A shortened provider conversation cannot be put back, so a restore known to fail stops here.
      if (restoreFiles) {
        yield* checkpoints.validateRestore({
          targets: [
            ...restoreTargets,
            ...restoredWithWorktree.map((submodule) => ({ scope: submodule, checkpoint })),
          ],
        });
      }

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const liveTurns = context.providerTurns.filter(
        (turn) =>
          turn.providerThreadId === providerThread.id &&
          (turn.runAttemptId === null ||
            (!rolledBackAttemptIds.has(turn.runAttemptId) &&
              // The current session never ran these, so its rewind must not look for them.
              !lostAttemptIds.has(turn.runAttemptId))),
      );
      // A fresh native conversation (a restart or resume recovery) leaves the older one intact.
      // A target before it is rolled back in the conversation that holds it.
      const nativeIdOf = (turn: { readonly runAttemptId: RunAttemptId | null }) =>
        turn.runAttemptId === null
          ? undefined
          : context.attemptNativeThreadIds.get(turn.runAttemptId);
      const targetNativeId =
        new Set(context.attemptNativeThreadIds.values()).size < 2
          ? undefined
          : rollbackTarget.type === "provider_turn"
            ? nativeIdOf(rollbackTarget.providerTurn)
            : liveTurns.map(nativeIdOf).find((nativeId) => nativeId !== undefined);
      const rollbackProviderThread =
        targetNativeId === undefined || providerThread.nativeThreadRef === null
          ? providerThread
          : {
              ...providerThread,
              nativeThreadRef: { ...providerThread.nativeThreadRef, nativeId: targetNativeId },
            };
      const providerThreadTurns =
        targetNativeId === undefined
          ? liveTurns
          : liveTurns.filter((turn) => nativeIdOf(turn) === targetNativeId);

      // A first prompt stopped before the provider started left no native conversation to rewind.
      const providerNeverStarted =
        rollbackProviderThread.nativeThreadRef?.nativeId == null &&
        providerThreadTurns.length === 0;

      const modelSelection = context.thread.modelSelection;
      const existingSession = context.providerSession;
      // Non-truncating providers (ACP) discard the native session instead of rewriting it, so
      // rollback never needs to cold-spawn or reload the outgoing process.
      const nonTruncatingProvider =
        existingSession?.capabilities.threads.canRollbackThread === true &&
        existingSession.capabilities.checkpointing.providerCanRollbackConversation === false;
      let session: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
      if (nonTruncatingProvider) {
        yield* ensureProviderCanOpen;
        session = Option.getOrUndefined(yield* sessions.get(providerThread.providerSessionId));
      } else {
        const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
          thread: context.thread,
          modelSelection,
        });
        session = yield* sessions.open({
          threadId: input.threadId,
          providerSessionId: providerThread.providerSessionId,
          modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          expectedDriver,
          ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
          ...(providerThread.nativeMetadata?.continuationKey === undefined
            ? {}
            : { expectedContinuationKey: providerThread.nativeMetadata.continuationKey }),
          ...(rollbackProviderThread.nativeThreadRef?.nativeId == null
            ? {}
            : { initialNativeThreadId: rollbackProviderThread.nativeThreadRef.nativeId }),
          ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : {
                initialProviderItemIdentityVersion:
                  providerThread.nativeMetadata.itemIdentityVersion,
              }),
        });
      }
      let rolledBackThread = providerThread;
      const nothingToDiscard = runsToRollback.length === 0;
      // Work an earlier rewind to this point left running could overwrite the restored files.
      const endsKeptWork =
        nothingToDiscard && restoreFiles && providerThread.rollbackKeptBackgroundWork === true;
      const providerRewinds = (!nothingToDiscard || endsKeptWork) && !providerNeverStarted;
      if (providerRewinds && session === undefined) {
        const { deliveredInstructions: _discarded, ...nativeMetadata } =
          providerThread.nativeMetadata ?? {};
        rolledBackThread = {
          ...providerThread,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          nativeHistory: null,
          ...(providerThread.nativeMetadata === null ? {} : { nativeMetadata }),
          status: "not_loaded",
        };
      } else if (providerRewinds && session !== undefined) {
        const snapshot = yield* session.rollbackThread({
          providerThread: rollbackProviderThread,
          target: rollbackTarget,
          providerThreadTurns,
          restoreFiles,
        });
        const sourceId = rollbackProviderThread.nativeThreadRef?.nativeId;
        // An empty session at the baseline has none of the old session's delivered handoffs.
        const startsEmpty =
          rollbackTarget.type === "thread_start" &&
          snapshot.providerThread.nativeThreadRef?.nativeId !== sourceId;
        const origin =
          sourceId === providerThread.nativeThreadRef?.nativeId
            ? (providerThread.nativeHistory?.origin ?? sourceId)
            : sourceId;
        rolledBackThread = {
          ...snapshot.providerThread,
          // A rewind can replace the native session. Queued and starting runs still point at this row.
          id: providerThread.id,
          createdAt: providerThread.createdAt,
          nativeHistory:
            session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
            !startsEmpty &&
            origin != null
              ? { origin }
              : null,
        };
      }
      const restored = restoreFiles
        ? yield* Effect.exit(
            checkpoints.restore({
              targets: restoreTargets,
              scopes: [scope, ...ownTargets],
              ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
              ...(input.requestedAt === undefined ? {} : { requestedAt: input.requestedAt }),
            }),
          )
        : Exit.void;
      // The provider already forgot the discarded turns: record that, or a retry rewinds kept
      // turns and plugins keep counting context told in them as known. Files stay as they were.
      if (Exit.isFailure(restored) && !providerRewinds) return yield* restored;
      // Lock against full-row thread writes that could restore the old native session after rollback.
      const committed = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          // A concurrent checkpoint.capture can commit between the initial load and this lock.
          const freshContext = yield* projections.getCheckpointRollbackContext(
            input.threadId,
            input,
          );
          if (freshContext.thread.deletedAt !== null) return null;
          if (
            freshContext.providerThread === undefined ||
            freshContext.providerThread.id !== freshContext.thread.activeProviderThreadId ||
            freshContext.providerThread.providerInstanceId !==
              freshContext.thread.modelSelection.instanceId
          ) {
            return yield* new CheckpointRollbackExecutionError({
              reason: "active-provider-changed",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            });
          }
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          // First, so a client that sees the runs rolled back already knows what was left.
          if (input.requestId !== undefined && unrestorable.length > 0) {
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: freshContext.thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...freshContext.thread,
                  rollbackUnrestored: {
                    requestId: input.requestId,
                    repositories: unrestorable.map(
                      (repository) => repository.label ?? path.basename(repository.cwd),
                    ),
                  },
                  updatedAt: now,
                },
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...rolledBackThread,
                // The next turn opens a fresh session with a summary of the kept turns.
                ...(targetSessionLost
                  ? {
                      nativeThreadRef: null,
                      nativeConversationHeadRef: null,
                      nativeHistory: null,
                      firstRunOrdinal: providerThread.firstRunOrdinal,
                      status: "not_loaded" as const,
                    }
                  : {}),
                // Usage measured before the rewind counts discarded turns; the kept turns' reports remain.
                contextUsage: null,
                ...(intermediateBaseline
                  ? { firstRunOrdinal: providerThread.firstRunOrdinal }
                  : {}),
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          const freshRewindHandoff = freshContext.rewindHandoff;
          const handoffsToClear = [
            ...(freshRewindHandoff === undefined ? [] : [freshRewindHandoff]),
            ...(freshContext.discardedInlineHandoffs ?? []).filter(
              (candidate) => candidate.id !== freshRewindHandoff?.id,
            ),
          ];
          for (const discarded of handoffsToClear) {
            // Inline history was part of the discarded prompt, even if the native session kept its id.
            const { delivery: _discarded, ...handoff } = discarded;
            events.push(
              yield* makeEvent({
                type: "context-handoff.updated",
                threadId: input.threadId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  toProviderThreadId: providerThread.id,
                  updatedAt: now,
                },
              }),
            );
          }
          for (const staleCheckpoint of freshContext.staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
          for (const plan of freshContext.discardedPlans ?? []) {
            events.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId === null ? {} : { runId: plan.runId }),
                nodeId: plan.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...plan, status: "superseded" },
              }),
            );
          }
          const rootNodesById = new Map(freshContext.rootNodes.map((node) => [node.id, node]));
          for (const run of freshContext.runsToRollback) {
            const rootNode =
              run.rootNodeId === null ? undefined : rootNodesById.get(run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          // Cancellation after the durable commit must not restore the old folder.
          yield* eventSink.write({ events }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                rollbackCommitted = true;
              }),
            ),
            Effect.uninterruptible,
          );
          return freshContext;
        }),
      );
      if (committed === null) return;
      // Later snapshots stay for a retried file restore.
      if (Exit.isFailure(restored)) {
        return yield* restored.pipe(
          Effect.mapError(
            (cause) =>
              new CheckpointRollbackExecutionError({
                reason: "restore-after-rewind",
                threadId: input.threadId,
                providerThreadId: input.providerThreadId,
                checkpointId: input.checkpointId,
                cause,
              }),
          ),
        );
      }

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them. Run root and repository cleanup concurrently to shorten the lock hold.
      const staleScopeCheckpoints = committed.staleCheckpoints.filter(
        (stale) => stale.scopeId === scope.id && stale.status !== "missing",
      );
      yield* Effect.all(
        [
          staleScopeCheckpoints.length > 0
            ? checkpoints.deleteStaleRefs({ scope, checkpoints: staleScopeCheckpoints }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Edit from here kept stale checkpoint refs", {
                    threadId: input.threadId,
                    cause,
                  }),
                ),
              )
            : Effect.void,
          checkpoints.discardRepositorySnapshots({
            rootScope: scope,
            thread: committed.thread,
            ordinals: committed.runsToRollback.map((run) => run.ordinal),
          }),
        ],
        { concurrency: 2, discard: true },
      );
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.worktreePath === null) return yield* execute(input);
          const worktreePath = path.resolve(thread.worktreePath);
          const rollback = withWorkspaceLease(worktreePath, execute(input));
          // Shared-workspace restores are rejected and conversation-only rewinds
          // touch no files; reserving for them would stall turn starts on the
          // slow provider rollback for nothing.
          yield* input.restoreFiles === false
            ? rollback
            : withCheckpointRestoreReservation(fileSystem, path, worktreePath, rollback);
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);

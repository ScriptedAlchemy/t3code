import type {
  ForkSideChatInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { sideChatHasStarted } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type { SideMessageAttempt } from "../../state/sent-side-messages";
import type { SideMessageReceipt } from "../../state/side-message-lookup";
import type { SideMessageIds } from "../../state/use-composer-drafts";
import type { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & { readonly titleSeed: string };

export type SideChatSettings = {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly modelSelection: ModelSelection;
};

type Command<Input, E> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, E>>;

/**
 * Sends `message` to a new side chat with `settings`, or returns the step that failed. The turn runs
 * in the side chat's own modes, which the fork copied from its parent, so nothing is sent until the
 * server has accepted both.
 */
export async function startSideChatTurn<E>(input: {
  readonly environmentId: EnvironmentId;
  readonly sideChat: {
    readonly id: ThreadId;
  };
  readonly message: SideChatMessage;
  readonly settings: SideChatSettings;
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly createdAt: string;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly setInteractionMode: Command<SetThreadInteractionModeInput, E>;
  readonly startTurn: Command<StartThreadTurnInput, E>;
}) {
  const { environmentId, sideChat, createdAt } = input;
  const { runtimeMode, interactionMode, modelSelection } = input.settings;
  const threadId = sideChat.id;
  const permissions = await input.setRuntimeMode({
    environmentId,
    input: { threadId, runtimeMode, createdAt },
  });
  if (permissions._tag === "Failure") return { step: "permissions", result: permissions } as const;
  const mode = await input.setInteractionMode({
    environmentId,
    input: { threadId, interactionMode, createdAt },
  });
  if (mode._tag === "Failure") return { step: "mode", result: mode } as const;
  const { titleSeed, ...content } = input.message;
  const result = await input.startTurn({
    environmentId,
    input: {
      threadId,
      commandId: input.commandId,
      message: { messageId: input.messageId, role: "user", ...content },
      modelSelection,
      titleSeed,
      runtimeMode,
      interactionMode,
      createdAt,
      // A replay after a lost reply could run under permissions another client raised since, so the
      // saved delivery asks the server what arrived instead.
      resendAfterSocketLoss: false,
    },
  });
  return result._tag === "Failure" ? ({ step: "message", result } as const) : null;
}

type SideChatShell = {
  readonly id: ThreadId;
  readonly lineage: { readonly sideChat?: boolean; readonly parentThreadId: ThreadId | null };
  readonly latestRun: unknown;
  readonly latestUserMessageAt: unknown;
};

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);
// Schema.Defect keeps the server error's name across RPC, but drops its tagged fields.
// A generic dispatch error can be returned even after the message was committed.
const isStoredRejection = Schema.is(
  Schema.Struct({ name: Schema.Literal("OrchestratorCommandPreviouslyRejectedError") }),
);

/** A retry may replace a refused command or a verified absent question on an unusable fork, once. */
export async function startSavedSideChat<E>(input: {
  readonly source: ScopedThreadRef;
  readonly attempt: SideMessageAttempt;
  readonly message: SideChatMessage;
  readonly settings: SideChatSettings;
  readonly title: string;
  readonly hasMessage: () => Promise<SideMessageReceipt>;
  readonly discard: (id: ThreadId) => void;
  readonly loadSideChat: (id: ThreadId) => Promise<SideChatShell | null>;
  readonly forkSideChat: Command<ForkSideChatInput, E>;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly setInteractionMode: Command<SetThreadInteractionModeInput, E>;
  readonly startTurn: Command<StartThreadTurnInput, E>;
}) {
  const { source, attempt } = input;
  const unavailable = { step: "unavailable" } as const;
  const start = async (retry: boolean) => {
    const { targetThreadId, commandId, messageId, forkCommandId } = attempt.ids;
    if (retry) {
      const receipt = await input.hasMessage();
      if (receipt === true) return null;
      if (receipt === "missing" || receipt === "used") return { step: "replace" } as const;
    }
    const fork = await input.forkSideChat({
      environmentId: source.environmentId,
      input: {
        commandId: forkCommandId,
        sourceThreadId: source.threadId,
        targetThreadId,
        title: input.title,
        creationSource: "mobile",
      },
    });
    if (fork._tag === "Failure") return { step: "fork", result: fork } as const;
    const sideChat = await input.loadSideChat(targetThreadId);
    // The replay may have created the fork, or the original dispatch may have finished while it ran.
    if (retry) {
      const arrived = await input.hasMessage();
      if (arrived === true) return null;
      if (arrived === null) return unavailable;
      if (arrived === "missing" || arrived === "used") return { step: "replace" } as const;
    }
    if (
      !sideChat ||
      sideChat.id !== targetThreadId ||
      sideChat.lineage.sideChat !== true ||
      sideChat.lineage.parentThreadId !== source.threadId
    )
      return unavailable;
    if (sideChatHasStarted(sideChat)) return unavailable;
    return startSideChatTurn({
      ...input,
      environmentId: source.environmentId,
      sideChat,
      commandId,
      messageId,
      createdAt: new Date().toISOString(),
    });
  };
  let retry = attempt.sentBefore;
  for (;;) {
    const failure = await start(retry);
    if (!failure || failure.step === "unavailable") return failure;
    const { targetThreadId, forkCommandId, commandId } = attempt.ids;
    if (failure.step !== "replace") {
      if (!retry || failure.step === "permissions" || failure.step === "mode") return failure;
      const error = Cause.squash(failure.result.cause);
      if (!isDispatchError(error) || !isStoredRejection(error.cause)) return failure;
      if (
        failure.step === "fork" &&
        (error.commandType !== "thread.fork" || error.commandId !== forkCommandId)
      )
        return failure;
      if (
        failure.step === "message" &&
        (error.commandType !== "message.dispatch" || error.commandId !== commandId)
      )
        return failure;
    }
    input.discard(targetThreadId);
    if (!(await attempt.replaceIds())) return unavailable;
    retry = false;
  }
}

type ReceiptProjection = {
  readonly thread: {
    readonly id: ThreadId;
    readonly deletedAt?: unknown;
    readonly archivedAt?: unknown;
  };
  readonly runs: ReadonlyArray<{
    readonly userMessageId: MessageId | null;
    readonly threadId?: ThreadId;
  }>;
  readonly turnItems: ReadonlyArray<{
    readonly type: string;
    readonly threadId?: ThreadId;
    readonly messageId?: MessageId;
    readonly policyApproval?: { readonly sourceCommandId: CommandId };
  }>;
};

/** The server derives this stable item ID from the message, independent of pagination and soft deletion. */
export async function readSideMessage(
  { targetThreadId, messageId, commandId }: SideMessageIds,
  readItem: (
    threadId: ThreadId,
    itemId: TurnItemId,
  ) => Promise<
    | { readonly threadId: ThreadId; readonly type: string; readonly messageId?: MessageId }
    | null
    | undefined
  >,
  readProjection: (threadId: ThreadId) => Promise<ReceiptProjection | null | undefined>,
  missingTarget?: (threadId: ThreadId) => Promise<boolean>,
): Promise<SideMessageReceipt> {
  const item = await readItem(
    targetThreadId,
    TurnItemId.make(`turn-item:message:${encodeURIComponent(messageId)}`),
  );
  if (
    item?.threadId === targetThreadId &&
    item.type === "user_message" &&
    item.messageId === messageId
  )
    return true;
  const projection = await readProjection(targetThreadId);
  if (projection === undefined) return null;
  if (!projection) {
    return item === null && (await missingTarget?.(targetThreadId)) ? "missing" : null;
  }
  if (projection.thread.id !== targetThreadId) return null;
  if (
    projection.runs.some((run) => run.userMessageId === messageId) ||
    projection.turnItems.some(
      (entry) =>
        (entry.type === "system_notice" && entry.policyApproval?.sourceCommandId === commandId) ||
        (entry.type === "user_message" &&
          entry.threadId === targetThreadId &&
          entry.messageId === messageId),
    )
  )
    return true;
  if (item !== null) return null;
  if (projection.thread.deletedAt != null) return "missing";
  if (
    projection.thread.archivedAt != null ||
    projection.runs.some((run) => run.threadId === targetThreadId) ||
    projection.turnItems.some(
      (entry) => entry.threadId === targetThreadId && entry.type === "user_message",
    )
  )
    return "used";
  return false;
}

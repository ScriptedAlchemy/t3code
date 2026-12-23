import type {
  ForkSideChatInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { sideChatHasStarted } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { TurnItemId, isRuntimeModeAbove } from "@t3tools/contracts";
import type { SideMessageAttempt } from "../../state/sent-side-messages";
import type { SideMessageIds } from "../../state/use-composer-drafts";
import type {
  ScopedThreadRef,
  CommandId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & { readonly titleSeed: string };

export type SideChatSettings = {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly modelSelection: ModelSelection;
  readonly freshContext?: boolean;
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
      // The server confirms a resent command id from its receipt, so a lost reply cannot
      // restore a question it already accepted.
      resendUntilAnswered: true,
      ...(input.settings.freshContext ? { freshContext: true } : {}),
    },
  });
  return result._tag === "Failure" ? ({ step: "message", result } as const) : null;
}

type SideChatShell = {
  readonly id: ThreadId;
  readonly lineage: { readonly sideChat?: boolean; readonly parentThreadId: ThreadId | null };
  readonly latestRun: unknown;
  readonly latestUserMessageAt: unknown;
  readonly runtimeMode: RuntimeMode;
};

/** The caller has saved these exact IDs. Never redirect a retry, even on a refusal or missing shell. */
export async function startSavedSideChat<E>(input: {
  readonly source: ScopedThreadRef;
  readonly attempt: SideMessageAttempt;
  readonly message: SideChatMessage;
  readonly settings: SideChatSettings;
  readonly title: string;
  readonly hasMessage: () => Promise<boolean | null>;
  readonly loadSideChat: (id: ThreadId) => Promise<SideChatShell | null>;
  readonly forkSideChat: Command<ForkSideChatInput, E>;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly setInteractionMode: Command<SetThreadInteractionModeInput, E>;
  readonly startTurn: Command<StartThreadTurnInput, E>;
}) {
  const {
    source,
    attempt: { ids, sentBefore },
  } = input;
  const { targetThreadId, commandId, messageId, forkCommandId } = ids;
  if (sentBefore && (await input.hasMessage()) === true) return null;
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
  if (
    !sideChat ||
    sideChat.id !== targetThreadId ||
    sideChat.lineage.sideChat !== true ||
    sideChat.lineage.parentThreadId !== source.threadId
  )
    return { step: "unavailable" } as const;
  if (sentBefore) {
    const arrived = await input.hasMessage();
    if (arrived === true) return null;
    if (arrived === null) return { step: "unavailable" } as const;
  }
  if (sideChatHasStarted(sideChat)) return { step: "unavailable" } as const;
  const settings =
    sentBefore && isRuntimeModeAbove(input.settings.runtimeMode, sideChat.runtimeMode)
      ? { ...input.settings, runtimeMode: sideChat.runtimeMode }
      : input.settings;
  return startSideChatTurn({
    ...input,
    environmentId: source.environmentId,
    sideChat,
    settings,
    commandId,
    messageId,
    createdAt: new Date().toISOString(),
  });
}

type ReceiptProjection = {
  readonly thread: { readonly id: ThreadId };
  readonly runs: ReadonlyArray<{ readonly userMessageId: MessageId | null }>;
  readonly turnItems: ReadonlyArray<{
    readonly type: string;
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
  readProjection: (threadId: ThreadId) => Promise<ReceiptProjection | null>,
): Promise<boolean | null> {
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
  if (!projection || projection.thread.id !== targetThreadId) return null;
  if (
    projection.runs.some((run) => run.userMessageId === messageId) ||
    projection.turnItems.some(
      (entry) =>
        entry.type === "system_notice" && entry.policyApproval?.sourceCommandId === commandId,
    )
  )
    return true;
  return item === null ? false : null;
}

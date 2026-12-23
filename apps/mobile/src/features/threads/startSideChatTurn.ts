import type {
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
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
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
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
  if (runtimeMode !== sideChat.runtimeMode) {
    const result = await input.setRuntimeMode({
      environmentId,
      input: { threadId, runtimeMode, createdAt },
    });
    if (result._tag === "Failure") return { step: "permissions", result } as const;
  }
  if (interactionMode !== sideChat.interactionMode) {
    const result = await input.setInteractionMode({
      environmentId,
      input: { threadId, interactionMode, createdAt },
    });
    if (result._tag === "Failure") return { step: "mode", result } as const;
  }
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
    },
  });
  return result._tag === "Failure" ? ({ step: "message", result } as const) : null;
}

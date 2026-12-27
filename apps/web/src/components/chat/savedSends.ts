import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2GetThreadProjectionInput,
  ORCHESTRATION_V2_WS_METHODS,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect } from "react";

import {
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  composerTargetKey,
  type DraftId,
  draftSync,
  returnFailedSend,
  returnSavedSend,
  revokeChangedPermission,
  savedSendId,
  type SavedSend,
  selectSavedSends,
  settleSavedSend,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useUiCompositionValue } from "../../federation/uiComposition";
import { connectionAtomRuntime } from "../../connection/runtime";
import { newMessageId, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { draftHistory, type SendDelivery } from "../../composerDraftVersions";

/** How long a message waits for a connection and an answer before it comes back regardless. */
const ASK_TIMEOUT_MS = 5_000;

const readThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:saved-send:thread",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

/** Whether these records of a thread have the message, or the card that holds it for approval. */
const hasMessage = (
  { messages, turnItems }: Pick<ThreadStructure, "messages" | "turnItems">,
  { commandId, messageId }: Pick<SendDelivery, "commandId" | "messageId">,
) =>
  messages.some(({ id }) => id === messageId) ||
  turnItems.some((item) => {
    if (item.type === "user_message") return item.messageId === messageId;
    const held = item.type === "system_notice" && item.policyApproval?.sourceCommandId;
    // The second is how a launch that first makes a worktree sends its message.
    return held === commandId || held === `${commandId}:initial-message`;
  });

/**
 * What the server knows of a message: `arrived`; `missing` from a thread that is there; `no-thread`;
 * or null without an answer. A thread's messages come only as its latest page, but its runs all
 * come, and so does every message it holds for approval, which has no run yet. A message that
 * steered a run has none either; that one is found by the page.
 */
export async function askAboutDelivery(
  environmentId: EnvironmentId,
  { threadId, commandId, messageId }: SendDelivery,
): Promise<"arrived" | "missing" | "no-thread" | null> {
  const read = (fields: NonNullable<OrchestrationV2GetThreadProjectionInput["fields"]>) =>
    runAtomCommand(
      appAtomRegistry,
      readThread,
      { environmentId, input: { threadId, fields } },
      { label: readThread.label, reportFailure: false, reportDefect: false },
    );
  const answers = [
    read(["runs"]).then((result) =>
      result._tag === "Success"
        ? result.value.runs.some(({ userMessageId }) => userMessageId === messageId)
        : result,
    ),
    read(["messages", "turnItems"]).then((result) =>
      result._tag === "Success" ? hasMessage(result.value, { commandId, messageId }) : result,
    ),
  ];
  // One yes is enough; the other answer may never come.
  const arrived = new Promise<"arrived">((resolve) => {
    for (const answer of answers) {
      void answer.then((found) => {
        if (found === true) resolve("arrived");
      });
    }
  });
  const everyAnswer = Promise.all(answers).then((found) => {
    if (found.includes(true)) return "arrived";
    if (found.every((answer) => answer === false)) return "missing";
    return found.every(
      // The server wraps failed reads in the same error, and those say nothing about the thread.
      (answer) =>
        typeof answer === "boolean" ||
        receiptSays(squashAtomCommandFailure(answer), "ProjectionStoreThreadNotFoundError"),
    )
      ? "no-thread"
      : null;
  });
  return Promise.race([arrived, everyAnswer]);
}

/** The same for a send that waits for it: null when no answer comes in time. */
export const askAboutDeliveryInTime: typeof askAboutDelivery = (environmentId, delivery) =>
  Promise.race([
    askAboutDelivery(environmentId, delivery),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ASK_TIMEOUT_MS)),
  ]);

/** Says which messages a window is sending. A lock ends with its page, however that ends. */
const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
const lockName = (id: MessageId) => `t3code:saved-send:${id}`;
/** Plain-HTTP LAN origins have no locks; there windows ask each other, and silence is a page gone. */
const channel =
  locks || typeof BroadcastChannel === "undefined"
    ? undefined
    : new BroadcastChannel("t3code:saved-sends");
const CHANNEL_REPLY_MS = 1_000;
type ChannelMessage = { readonly asks: MessageId } | { readonly sending: MessageId };
const post = (message: ChannelMessage) =>
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
  channel?.postMessage(message);

const ends = new Map<MessageId, () => void>();
channel?.addEventListener("message", ({ data }: MessageEvent<ChannelMessage>) => {
  if ("asks" in data && ends.has(data.asks)) post({ sending: data.asks });
});

function isSentElsewhere(id: MessageId): Promise<boolean> {
  if (!channel) return Promise.resolve(false);
  return new Promise((resolve) => {
    const answer = (sending: boolean) => {
      clearTimeout(timer);
      channel.removeEventListener("message", onMessage);
      resolve(sending);
    };
    const onMessage = ({ data }: MessageEvent<ChannelMessage>) => {
      if ("sending" in data && data.sending === id) answer(true);
    };
    const timer = setTimeout(() => answer(false), CHANNEL_REPLY_MS);
    channel.addEventListener("message", onMessage);
    post({ asks: id });
  });
}

/** Resolves once no window is sending the message; rejects when `signal` aborts first. */
async function sendingEnds(id: MessageId, signal: AbortSignal): Promise<void> {
  if (locks) return locks.request(lockName(id), { signal }, () => {});
  while (await isSentElsewhere(id)) {
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, CHANNEL_REPLY_MS));
  }
  signal.throwIfAborted();
}

/** The ids of a new message for `threadId`. */
export const newDelivery = (threadId: ThreadId): SendDelivery => ({
  threadId,
  commandId: CommandId.make(randomUUID()),
  messageId: newMessageId(),
});

/** How the draft goes out: as before if it is a message that came back unchanged, or as a new one. */
export function planSavedSend(
  target: ComposerThreadTarget,
  kind: SavedSend["kind"],
  create: () => SendDelivery,
): Pick<SavedSend, "kind" | "deliveries"> & { readonly sentBefore: boolean } {
  const shown = selectSavedSends(target)(useComposerDraftStore.getState()).find(
    (send) => send.shown && send.kind === kind,
  );
  return { kind, deliveries: shown?.deliveries ?? [create()], sentBefore: Boolean(shown) };
}

/**
 * Clears the composer and saves its content as this message. Until `endSavedSend`, other windows
 * leave the message to this one.
 */
export function beginSavedSend(
  target: ComposerThreadTarget,
  { kind, deliveries }: Pick<SavedSend, "kind" | "deliveries">,
  settings: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly modelSelection: ModelSelection;
  },
  /** What it says, where that is not the draft. */
  content?: Partial<ComposerThreadDraftState>,
): void {
  const { runtimeMode, interactionMode, modelSelection } = settings;
  const id = savedSendId({ deliveries });
  const provider = draftHistory();
  if (provider) ends.set(id, provider.beginSend(id));
  else {
    const ended = new Promise<void>((resolve) => ends.set(id, resolve));
    locks?.request(lockName(id), { mode: "shared" }, () => ended).catch(() => {});
  }
  useComposerDraftStore.getState().clearComposerContent(target, {
    savedSend: {
      kind,
      deliveries,
      settings: {
        runtimeMode,
        interactionMode,
        modelSelectionByProvider: { [modelSelection.instanceId]: modelSelection },
        activeProvider: modelSelection.instanceId,
      },
      ...(content && { content }),
    },
  });
}

/** Whether the server's receipt for a command says this, wherever its error wraps that answer. */
function receiptSays(error: unknown, name: string): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause.name === name) return true;
  }
  return false;
}

/** The server ran the command for another thread. It answers so only once it accepted it. */
export const isAlreadyHandled = (error: unknown) =>
  receiptSays(error, "OrchestratorCommandIdConflictError");

/** Every window derives the same one. */
export function nextCommandId(commandId: CommandId): CommandId {
  const [, base = commandId, retry = "0"] = /^(.*)~(\d+)$/.exec(commandId) ?? [];
  return CommandId.make(`${base}~${Number(retry) + 1}`);
}

/**
 * Sends a message under its command id. The server never runs an id it has rejected, so the message
 * then goes on under the next one, which every window derives alike. No other error proves that the
 * message is not there.
 */
export async function sendDelivery<A, E>(
  delivery: SendDelivery,
  send: (commandId: CommandId) => Promise<AtomCommandResult<A, E>>,
  onDelivery: (delivery: SendDelivery) => void,
): Promise<AtomCommandResult<A, E>> {
  let { commandId } = delivery;
  let result = await send(commandId);
  while (
    result._tag === "Failure" &&
    receiptSays(squashAtomCommandFailure(result), "OrchestratorCommandPreviouslyRejectedError")
  ) {
    commandId = nextCommandId(commandId);
    onDelivery({ ...delivery, commandId });
    result = await send(commandId);
  }
  return result;
}

/**
 * Ends a send that is `done` with, or that `failed`. A failed one keeps its ids, so that sending it
 * once more cannot run it twice, and leaves again if it turns out to have arrived.
 */
export function endSavedSend(id: MessageId, outcome: "done" | "failed"): void {
  if (outcome === "done") settleSavedSend(id);
  else returnFailedSend(id);
  ends.get(id)?.();
  ends.delete(id);
}

/** Turns a draft into the thread it started; an open draft page follows, with what was typed. */
export function openStartedThread(draftId: DraftId, thread: ScopedThreadRef): void {
  const drafts = useComposerDraftStore.getState();
  drafts.markDraftThreadPromoting(draftId, thread);
  drafts.finalizePromotedDraftThread(draftId);
}

/**
 * Brings back the thread's sends that did not arrive before a reload, and forgets those that did,
 * even once they are back in the composer.
 */
export function useSavedSends(target: ComposerThreadTarget, environmentId: EnvironmentId): void {
  const provider = useUiCompositionValue((state) => state.draftHistory);
  const draftId = typeof target === "string" ? target : null;
  const threadId = typeof target === "string" ? null : target.threadId;
  // Not the messages: one that another window sends again has to be asked about again.
  const attempts = useComposerDraftStore((state) =>
    (state.savedSendsByThreadKey[composerTargetKey(target)] ?? [])
      .flatMap((send) => (send.status === "sending" ? [] : [send.attempt]))
      .join(" "),
  );
  const hasReturnedMessage = attempts.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a local permission override expires when the server changes mode or this composer closes
  useEffect(() => {
    // A draft's thread has no mode on the server yet.
    if (!hasReturnedMessage || threadId === null) return;
    const ref = { environmentId, threadId };
    const stop = appAtomRegistry.subscribe(environmentThreadShells.threadShellAtom(ref), (thread) =>
      revokeChangedPermission(ref, thread?.runtimeMode),
    );
    return () => {
      stop();
      revokeChangedPermission(ref, undefined);
    };
  }, [environmentId, threadId, hasReturnedMessage]);
  const session = Option.getOrNull(
    AsyncResult.getOrElse(
      useAtomValue(environmentSession.transportSessionAtom(environmentId)),
      () => Option.none(),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server about messages an earlier page sent, once per connection
  useEffect(() => {
    const ref = threadId === null ? draftId : { environmentId, threadId };
    if (ref === null) return;
    const stopped = new AbortController();
    const { signal } = stopped;
    const find = (attempt: string) =>
      useComposerDraftStore
        .getState()
        .savedSendsByThreadKey[composerTargetKey(ref)]?.find((send) => send.attempt === attempt);
    const settle = (attempt: string, arrived: boolean) => {
      const send = signal.aborted ? undefined : find(attempt);
      if (!send) return;
      if (arrived) {
        settleSavedSend(savedSendId(send));
        if (typeof ref === "string") {
          const [{ threadId }] = send.deliveries;
          openStartedThread(ref, scopeThreadRef(environmentId, threadId));
        }
      } else if (send.status === "unconfirmed") returnSavedSend(savedSendId(send));
    };
    // The thread on screen can have it before the server answers, or get it after.
    const watchThread = (thread: ScopedThreadRef, attempt: string, delivery: SendDelivery) => {
      const stop = appAtomRegistry.subscribe(
        environmentThreadDetails.quietThreadAtom(thread),
        (current) => {
          if (current && hasMessage(current.projection, delivery)) settle(attempt, true);
        },
        { immediate: true },
      );
      signal.addEventListener("abort", stop);
    };
    const check = async (attempt: string) => {
      if (provider) {
        let send = find(attempt);
        return provider.recoverSend({
          signal,
          timeout: ASK_TIMEOUT_MS,
          wait: () => (send ? provider.sendingEnds(savedSendId(send), signal) : Promise.resolve()),
          refresh: () => {
            draftSync.sync();
            send = find(attempt);
            return Boolean(send);
          },
          watch: () => {
            if (send?.kind === "thread" && typeof ref !== "string") {
              watchThread(ref, attempt, send.deliveries[0]);
            }
          },
          ask:
            session === null
              ? null
              : async () =>
                  (await askAboutDelivery(environmentId, send!.deliveries[0])) === "arrived",
          settle: (arrived) => settle(attempt, arrived),
        });
      }
      const waiting = find(attempt);
      if (waiting) await sendingEnds(savedSendId(waiting), signal);
      // Another window may have settled it before the news of it got here, or during a send here.
      draftSync.sync();
      const send = find(attempt);
      if (!send) return;
      if (send.kind === "thread" && typeof ref !== "string") {
        watchThread(ref, attempt, send.deliveries[0]);
      }
      const timer = setTimeout(() => settle(attempt, false), ASK_TIMEOUT_MS);
      signal.addEventListener("abort", () => clearTimeout(timer));
      if (session === null) return;
      const answer = await askAboutDelivery(environmentId, send.deliveries[0]);
      clearTimeout(timer);
      settle(attempt, answer === "arrived");
    };
    for (const attempt of attempts ? attempts.split(" ") : []) check(attempt).catch(() => {});
    return () => stopped.abort();
  }, [environmentId, draftId, threadId, attempts, session, provider]);
}

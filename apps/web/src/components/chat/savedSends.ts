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
  type OrchestrationV2GetThreadProjectionInput,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useEffect } from "react";

import {
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  followSavedSends,
  isShownAlone,
  markSavedSendShown,
  releaseSavedSend,
  savedSendId,
  type SavedSend,
  selectSavedSends,
  type SendDelivery,
  settleSavedSend,
  showSavedSend,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { connectionAtomRuntime } from "../../connection/runtime";
import { newMessageId, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { restoreComposerDraft } from "./chatViewSend";

/** How long a message waits for a connection and an answer before it comes back regardless. */
const ASK_TIMEOUT_MS = 5_000;

const readThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:saved-send:thread",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

const isServerAnswer = Schema.is(OrchestrationV2GetThreadProjectionError);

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
  const [runs, recent] = await Promise.all([read(["runs"]), read(["messages", "turnItems"])]);
  if (
    (runs._tag === "Success" &&
      runs.value.runs.some(({ userMessageId }) => userMessageId === messageId)) ||
    (recent._tag === "Success" && hasMessage(recent.value, { commandId, messageId }))
  ) {
    return "arrived";
  }
  if (runs._tag === "Success" && recent._tag === "Success") return "missing";
  return [runs, recent].every(
    (result) => result._tag === "Success" || isServerAnswer(squashAtomCommandFailure(result)),
  )
    ? "no-thread"
    : null;
}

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
    (send) => isShownAlone(send) && send.kind === kind,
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
  const ended = new Promise<void>((resolve) => ends.set(id, resolve));
  locks?.request(lockName(id), { mode: "shared" }, () => ended).catch(() => {});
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
  const [, base = delivery.commandId, earlier = "0"] =
    /^(.*)~(\d+)$/.exec(delivery.commandId) ?? [];
  let retry = Number(earlier);
  let result = await send(delivery.commandId);
  while (
    result._tag === "Failure" &&
    receiptSays(squashAtomCommandFailure(result), "OrchestratorCommandPreviouslyRejectedError")
  ) {
    retry += 1;
    const commandId = CommandId.make(`${base}~${retry}`);
    onDelivery({ ...delivery, commandId });
    result = await send(commandId);
  }
  return result;
}

/**
 * Ends a send that is `done` with, because it arrived or its failure was reported with its text; or
 * that is back in the composer after the draft of `failedOver`; or that is `unsent` and still has to
 * come back. The last two keep its ids, so that sending it once more cannot run it twice, and leave
 * again if it turns out to have arrived.
 */
export function endSavedSend(
  target: ComposerThreadTarget,
  id: MessageId,
  outcome: "done" | "unsent" | { readonly failedOver: ComposerThreadDraftState | null },
): void {
  if (outcome === "done") settleSavedSend(target, id);
  else if (outcome === "unsent") releaseSavedSend(target, id);
  else markSavedSendShown(target, id, outcome.failedOver);
  ends.get(id)?.();
  ends.delete(id);
}

/** Messages that found another one in the composer, or on its way and maybe about to return there. */
const waiting = new Set<MessageId>();

/** Puts a message back in the composer, by itself or after what the user typed since. */
function bringBack(target: ComposerThreadTarget, message: SavedSend) {
  const id = savedSendId(message);
  const taken = selectSavedSends(target)(useComposerDraftStore.getState()).some(
    (send) => send.shown || send.status === "sending",
  );
  // Joined, two messages would go out as one.
  if (taken) waiting.add(id);
  if (taken || showSavedSend(target, message) || waiting.has(id)) return;
  const before = useComposerDraftStore.getState().getComposerDraft(target);
  const { prompt, images, files, ...rest } = message.draft;
  // As a failed send does. With the typed text it is a new message.
  restoreComposerDraft(target, {
    terminalContexts: rest.terminalContexts,
    previewAnnotations: rest.previewAnnotations,
    reviewComments: rest.reviewComments,
    threadContexts: rest.threadContexts,
    environmentContexts: rest.environmentContexts,
    ...(rest.knowledgeContexts ? { knowledgeContexts: [...rest.knowledgeContexts] } : {}),
    replyTo: rest.replyTo,
    images,
    files,
    attachments: [...images, ...files],
    messageText: prompt,
    draftText: prompt,
  });
  for (const restored of rest.restoredMessages ?? []) {
    useComposerDraftStore.getState().addRestoredMessage(target, restored);
  }
  markSavedSendShown(target, id, before);
}

/**
 * Brings back the thread's sends that did not arrive before a reload, and forgets those that did,
 * even once they are back in the composer.
 */
export function useSavedSends({ environmentId, threadId }: ScopedThreadRef): void {
  const ids = useComposerDraftStore((state) =>
    selectSavedSends({ environmentId, threadId })(state)
      .flatMap((send) => (send.status === "sending" ? [] : [savedSendId(send)]))
      .join(" "),
  );
  const session = Option.getOrNull(
    AsyncResult.getOrElse(
      useAtomValue(environmentSession.transportSessionAtom(environmentId)),
      () => Option.none(),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server about messages an earlier page sent, once per connection
  useEffect(() => {
    const ref = { environmentId, threadId };
    const stopped = new AbortController();
    const { signal } = stopped;
    const find = (id: string) =>
      selectSavedSends(ref)(useComposerDraftStore.getState()).find(
        (send) => savedSendId(send) === id && send.status !== "sending",
      );
    const settle = (id: string, arrived: boolean) => {
      const send = signal.aborted ? undefined : find(id);
      if (!send) return;
      if (arrived) settleSavedSend(ref, savedSendId(send));
      else if (!send.shown) bringBack(ref, send);
    };
    const check = async (id: string) => {
      await sendingEnds(MessageId.make(id), signal);
      // Another window may have settled it before the news of it got here, or during a send here.
      followSavedSends();
      const send = find(id);
      if (!send) return;
      const timer = setTimeout(() => settle(id, false), ASK_TIMEOUT_MS);
      signal.addEventListener("abort", () => clearTimeout(timer));
      if (session === null) return;
      const answer = await askAboutDelivery(environmentId, send.deliveries[0]);
      clearTimeout(timer);
      settle(id, answer === "arrived");
      // A request the last page sent can still get there after that.
      if (send.kind !== "thread" || signal.aborted) return;
      const atom = environmentThreadDetails.quietThreadAtom(ref);
      const stop = appAtomRegistry.subscribe(
        atom,
        (thread) => {
          if (thread && hasMessage(thread.projection, send.deliveries[0])) settle(id, true);
        },
        { immediate: true },
      );
      signal.addEventListener("abort", stop);
    };
    for (const id of ids ? ids.split(" ") : []) check(id).catch(() => {});
    const unsubscribe = useComposerDraftStore.subscribe(() => {
      for (const id of waiting) {
        const send = find(id);
        if (send && !send.shown) bringBack(ref, send);
      }
    });
    return () => {
      stopped.abort();
      unsubscribe();
    };
  }, [environmentId, threadId, ids, session]);
}

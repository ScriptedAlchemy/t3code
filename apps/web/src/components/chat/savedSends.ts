import { useAtomValue } from "@effect/atom-react";
import {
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
  type ScopedThreadRef,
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
  savedSendId,
  type SavedSend,
  selectSavedSends,
  type SendDelivery,
  settleSavedSend,
  showSavedSend,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import { restoreComposerDraft } from "./chatViewSend";

/** How long a message waits for a connection and an answer before it comes back regardless. */
const ASK_TIMEOUT_MS = 5_000;

const readThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:saved-send:thread",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});

const isServerAnswer = Schema.is(OrchestrationV2GetThreadProjectionError);

/**
 * What the server knows of a message: `arrived`; `missing` from a thread that is there; `no-thread`;
 * or null without an answer. A thread's messages come only as its latest page, but its runs all
 * come, and so does every message it holds for approval, which has no run yet.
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
  const [runs, held] = await Promise.all([read(["runs"]), read(["turnItems"])]);
  if (
    (runs._tag === "Success" &&
      runs.value.runs.some(({ userMessageId }) => userMessageId === messageId)) ||
    (held._tag === "Success" &&
      held.value.turnItems.some(
        (item) =>
          item.type === "system_notice" && item.policyApproval?.sourceCommandId === commandId,
      ))
  ) {
    return "arrived";
  }
  if (runs._tag === "Success" && held._tag === "Success") return "missing";
  return [runs, held].every(
    (result) => result._tag === "Success" || isServerAnswer(squashAtomCommandFailure(result)),
  )
    ? "no-thread"
    : null;
}

/** Says which messages a window is sending. A lock ends with its page, however that ends. */
const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
const lockName = (id: MessageId) => `t3code:saved-send:${baseId(id)}`;
/** The id without the retries of `nextDelivery`, under which a send is one and the same. */
const baseId = (id: MessageId) => id.replace(/~\d+$/, "");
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

const ends = new Map<string, () => void>();
channel?.addEventListener("message", ({ data }: MessageEvent<ChannelMessage>) => {
  if ("asks" in data && ends.has(baseId(data.asks))) post({ sending: data.asks });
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

/**
 * How to deliver the draft: as before if it is a message that came back unchanged, or with new ids.
 * Null for a message that is not the draft, such as one typed in answer to a question. Until
 * `endSavedSend`, other windows leave the message to this one.
 */
export function beginSavedSend(
  target: ComposerThreadTarget | null,
  kind: SavedSend["kind"],
  newDelivery: () => SendDelivery,
): Pick<SavedSend, "kind" | "deliveries"> & { readonly sentBefore: boolean } {
  const shown =
    target &&
    selectSavedSends(target)(useComposerDraftStore.getState()).find(
      (send) => isShownAlone(send) && send.kind === kind,
    );
  const deliveries = shown ? shown.deliveries : ([newDelivery()] as const);
  if (target) {
    const id = savedSendId({ deliveries });
    const ended = new Promise<void>((resolve) => ends.set(baseId(id), resolve));
    locks?.request(lockName(id), { mode: "shared" }, () => ended).catch(() => {});
  }
  return { kind, deliveries, sentBefore: Boolean(shown) };
}

/**
 * The next ids of a message whose ids the server has rejected for good. Every window derives the
 * same ones, so the message still cannot run twice.
 */
export function nextDelivery(delivery: SendDelivery): SendDelivery {
  const next = (id: string) => {
    const [, base = id, retry = "0"] = /^(.*)~(\d+)$/.exec(id) ?? [];
    return `${base}~${Number(retry) + 1}`;
  };
  return {
    ...delivery,
    commandId: CommandId.make(next(delivery.commandId)),
    messageId: MessageId.make(next(delivery.messageId)),
  };
}

/**
 * Ends a send that `arrived`, or that is back in the composer after the draft of `failedOver`. It
 * keeps its ids, so that sending it once more cannot run it twice, and leaves again if it turns out
 * to have arrived.
 */
export function endSavedSend(
  target: ComposerThreadTarget,
  id: MessageId,
  outcome: "arrived" | { readonly failedOver: ComposerThreadDraftState | null },
): void {
  if (outcome === "arrived") settleSavedSend(target, id);
  else {
    markSavedSendShown(target, id, outcome.failedOver);
    // Another window may have settled it meanwhile.
    followSavedSends();
  }
  ends.get(baseId(id))?.();
  ends.delete(baseId(id));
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
      // That window may have settled it before the news of it got here.
      followSavedSends();
      const send = find(id);
      if (!send) return;
      const timer = setTimeout(() => settle(id, false), ASK_TIMEOUT_MS);
      signal.addEventListener("abort", () => clearTimeout(timer));
      if (session === null) return;
      const answer = await askAboutDelivery(environmentId, send.deliveries[0]);
      clearTimeout(timer);
      settle(id, answer === "arrived");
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

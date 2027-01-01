import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { threadOutboxRetryDelayMs } from "./threadOutbox.ts";

/**
 * A message to an existing thread, kept on disk from the tap until the server has it. A resend
 * carries the same ids and uploaded attachments, so the server replays one it already took.
 */
export const PendingThreadSend = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  createdAt: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  context: Schema.optional(OrchestrationMessageContext),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  dispatchMode: Schema.Literals(["auto", "queue", "steer", "restart", "start"]),
  freshContext: Schema.optional(Schema.Boolean),
  compactFirst: Schema.optional(Schema.Boolean),
});
export type PendingThreadSend = typeof PendingThreadSend.Type;

const SendsFile = Schema.Struct({ sends: Schema.Array(Schema.Unknown) });
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(SendsFile));
// Each entry decodes alone, so one unreadable send drops only itself.
const decodeSend = Schema.decodeUnknownOption(PendingThreadSend);
const encodeFile = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ sends: Schema.Array(PendingThreadSend) })),
);

/** What one delivery attempt did: the server has it, it may yet, or it refused it. */
export type ThreadSendOutcome =
  | { readonly _tag: "Delivered" }
  | { readonly _tag: "Retry" }
  | {
      readonly _tag: "Rejected";
      readonly message: string;
      /** What refused it, for a caller that reports it itself. */
      readonly cause?: unknown;
    };

export interface ThreadSendOutboxOptions {
  /** The saved file's contents, undefined when there is none; rejects when it cannot be read. */
  readonly read: () => Promise<string | undefined>;
  readonly write: (contents: string) => Promise<void>;
  readonly deliver: (send: PendingThreadSend) => Promise<ThreadSendOutcome>;
  /** Whether `environmentId` can take a send now. */
  readonly isReady: (environmentId: EnvironmentId) => boolean;
  /** A send the server refused after the composer let go of it; hand its text back. */
  readonly onRejected: (send: PendingThreadSend, message: string) => void;
  /** Runs a backed-off send's next attempt after `ms`; the host owns its timers. */
  readonly setTimer: (run: () => void, ms: number) => void;
}

/**
 * Owns existing-thread sends from tap to server receipt, through reconnects and restarts. The
 * composer's copy is released only once `track` has the send on disk.
 */
export function createThreadSendOutbox(options: ThreadSendOutboxOptions) {
  const { setTimer } = options;
  let sends: ReadonlyArray<PendingThreadSend> = [];
  let loaded: Promise<boolean> | undefined;
  let writes: Promise<void> = Promise.resolve();
  const inFlight = new Map<MessageId, Promise<ThreadSendOutcome>>();
  const attempts = new Map<MessageId, number>();
  const waiting = new Set<MessageId>();

  const serialize = <A>(run: () => Promise<A>): Promise<A> => {
    const result = writes.then(run);
    writes = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  /** Reads the saved sends once; false keeps the unread file from being overwritten. */
  const load = (): Promise<boolean> => {
    loaded ??= options.read().then(
      (raw) => {
        const saved = raw === undefined ? Option.none() : decodeFile(raw);
        const read = Option.isSome(saved)
          ? saved.value.sends.flatMap((entry) => Option.toArray(decodeSend(entry)))
          : [];
        const known = new Set(sends.map((send) => send.messageId));
        sends = [...read.filter((send) => !known.has(send.messageId)), ...sends];
        return true;
      },
      () => {
        loaded = undefined;
        return false;
      },
    );
    return loaded;
  };

  /** Saves the send; resolves false when it is not on disk, so the caller keeps its copy. */
  const track = async (send: PendingThreadSend): Promise<boolean> => {
    if (!(await load())) return false;
    return serialize(async () => {
      const next = [...sends.filter((entry) => entry.messageId !== send.messageId), send];
      try {
        await options.write(encodeFile({ sends: next }));
      } catch {
        return false;
      }
      sends = next;
      return true;
    });
  };

  // Settling is final even when the write fails; the next write saves the whole list.
  const settle = (messageId: MessageId): Promise<void> =>
    serialize(async () => {
      attempts.delete(messageId);
      waiting.delete(messageId);
      if (!sends.some((send) => send.messageId === messageId)) return;
      sends = sends.filter((send) => send.messageId !== messageId);
      await options.write(encodeFile({ sends })).catch(() => undefined);
    });

  const backOff = (messageId: MessageId) => {
    const attempt = (attempts.get(messageId) ?? 0) + 1;
    attempts.set(messageId, attempt);
    waiting.add(messageId);
    setTimer(() => {
      waiting.delete(messageId);
      void resume();
    }, threadOutboxRetryDelayMs(attempt));
  };

  /**
   * One attempt for a tracked send; concurrent calls share it. `owned` is true while the composer
   * still shows the outcome itself, so a refusal is not handed back twice.
   */
  const attempt = (send: PendingThreadSend, owned = false): Promise<ThreadSendOutcome> => {
    const running = inFlight.get(send.messageId);
    if (running) return running;
    const run = options
      .deliver(send)
      .catch((): ThreadSendOutcome => ({ _tag: "Retry" }))
      .then(async (outcome) => {
        if (outcome._tag === "Retry") {
          backOff(send.messageId);
          return outcome;
        }
        await settle(send.messageId);
        if (outcome._tag === "Rejected" && !owned) options.onRejected(send, outcome.message);
        return outcome;
      })
      .finally(() => inFlight.delete(send.messageId));
    inFlight.set(send.messageId, run);
    return run;
  };

  /**
   * Sends every saved send whose environment is ready and that is not backing off; resolves once
   * the attempts it started have finished.
   */
  function resume(): Promise<void> {
    const started: Array<Promise<ThreadSendOutcome>> = [];
    for (const send of sends) {
      if (inFlight.has(send.messageId) || waiting.has(send.messageId)) continue;
      if (options.isReady(send.environmentId)) started.push(attempt(send));
    }
    return Promise.all(started).then(() => undefined);
  }

  /** The environment just became ready: failures while it was away say nothing about it now. */
  const environmentReady = (environmentId: EnvironmentId): Promise<void> => {
    for (const send of sends) {
      if (send.environmentId !== environmentId) continue;
      attempts.delete(send.messageId);
      waiting.delete(send.messageId);
    }
    return resume();
  };

  /** Drops a removed environment's sends; they are never sent, even if it is paired again. */
  const forgetEnvironment = (environmentId: EnvironmentId): Promise<void> =>
    serialize(async () => {
      const kept = sends.filter((send) => send.environmentId !== environmentId);
      if (kept.length === sends.length) return;
      sends = kept;
      await options.write(encodeFile({ sends })).catch(() => undefined);
    });

  return {
    load,
    track,
    attempt,
    resume,
    environmentReady,
    forgetEnvironment,
    pending: (): ReadonlyArray<PendingThreadSend> => sends,
  };
}

export type ThreadSendOutbox = ReturnType<typeof createThreadSendOutbox>;

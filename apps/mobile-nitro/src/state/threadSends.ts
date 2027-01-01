import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/state/thread-outbox";
import {
  createThreadSendOutbox,
  type ThreadSendOutcome,
} from "@t3tools/client-runtime/state/thread-send-outbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { m as mNow } from "../i18n/messages.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import { alert } from "../ui/uikit.ts";
import { restoreComposerDraft } from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentReadyAtom, readEnvironmentReady } from "./threadOutbox.ts";
import { workspaceConnections } from "./threadList.ts";
import {
  deliverThreadSend,
  prepareThreadSend,
  releaseComposerPick,
  type SendMessageInput,
} from "./threads.ts";

/**
 * Messages to existing threads, kept from the tap until the server has them, so a reconnect or a
 * restart resends each with its own ids and uploaded attachments. New threads use threadOutbox.
 */
const SENDS_FILE = "thread-sends.json";

const outbox = createThreadSendOutbox({
  read: () => readDocumentFileMovedFromCache(t3Platform(), SENDS_FILE),
  write: (contents) => t3Platform().writeDocumentFile(SENDS_FILE, contents),
  deliver: async (send): Promise<ThreadSendOutcome> => {
    const result = await deliverThreadSend(send, { outbox: true });
    if (result._tag === "Success") return { _tag: "Delivered" };
    // An interrupt or a lost socket says nothing about whether the server has it: resend.
    if (Cause.hasInterrupts(result.cause)) return { _tag: "Retry" };
    if (shouldRetryThreadOutboxDelivery(Cause.squash(result.cause))) return { _tag: "Retry" };
    return { _tag: "Rejected", message: atomCommandFailureMessage(result, mNow), cause: result };
  },
  isReady: readEnvironmentReady,
  setTimer: (run, ms) => void setTimeout(run, ms),
  // The composer has let go of it, so its text goes back to the thread's draft with the reason.
  onRejected: (send, message) => {
    restoreComposerDraft(`${send.environmentId}:${send.threadId}`, send.text, []);
    alert(mNow(msg("Could not send queued message")), message);
  },
});

const readyEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const ready = new Set<EnvironmentId>();
  for (const { environmentId } of get(workspaceConnections.environmentsAtom)) {
    if (get(environmentReadyAtom(environmentId))) ready.add(environmentId);
  }
  return ready;
});

let started: Promise<boolean> | undefined;

/** Reads the saved sends and resends each when its environment is ready. Safe to call often. */
export function startThreadSends(): Promise<boolean> {
  started ??= outbox.load().then((loaded) => {
    if (!loaded) {
      started = undefined;
      return false;
    }
    let ready = new Set<EnvironmentId>();
    appAtomRegistry.subscribe(
      readyEnvironmentIdsAtom,
      (next) => {
        const previous = ready;
        ready = new Set(next);
        for (const environmentId of next) {
          if (!previous.has(environmentId)) outbox.environmentReady(environmentId);
        }
      },
      { immediate: true },
    );
    return true;
  });
  return started;
}

/**
 * Sends a message into an existing thread through the outbox. `onSent` runs once the message is
 * on disk, so the composer may drop its copy; a send cut off later resends by itself. Resolves
 * Success when the server has it or the outbox will resend it, the refusal otherwise.
 */
export async function sendThreadMessage(input: SendMessageInput) {
  const prepared = prepareThreadSend(input);
  if (prepared === null) return null;
  const { send, pick } = prepared;
  if (!(await startThreadSends()) || !(await outbox.track(send))) {
    // Not on disk: the composer keeps its copy until the message leaves, as before.
    return deliverThreadSend(send, input.onSent ? { onSent: input.onSent } : {}).then((result) => {
      if (result._tag === "Success") releaseComposerPick(input, pick);
      return result;
    });
  }
  input.onSent?.();
  const outcome = readEnvironmentReady(send.environmentId)
    ? await outbox.attempt(send, true)
    : ({ _tag: "Retry" } as const);
  if (outcome._tag !== "Rejected") {
    releaseComposerPick(input, pick);
    return AsyncResult.success(undefined);
  }
  return outcome.cause as Extract<
    Awaited<ReturnType<typeof deliverThreadSend>>,
    { readonly _tag: "Failure" }
  >;
}

clearWhenEnvironmentRemoved((environmentId) => outbox.forgetEnvironment(environmentId));

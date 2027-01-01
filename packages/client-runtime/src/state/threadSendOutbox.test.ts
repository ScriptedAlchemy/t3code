import { describe, expect, it } from "@rstest/core";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  createThreadSendOutbox,
  type PendingThreadSend,
  type ThreadSendOutboxOptions,
  type ThreadSendOutcome,
} from "./threadSendOutbox.ts";

const environmentId = EnvironmentId.make("env-1");

const send: PendingThreadSend = {
  environmentId,
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
  commandId: CommandId.make("command-1"),
  createdAt: "2027-01-01T00:00:00.000Z",
  text: "Ship it",
  attachments: [
    { type: "image", id: "upload-1", name: "shot.png", mimeType: "image/png", sizeBytes: 12 },
  ],
  runtimeMode: "auto",
  interactionMode: "default",
  dispatchMode: "queue",
};

/** A device whose saved file outlives each outbox, as an app restart does. */
function device() {
  const disk = { file: undefined as string | undefined };
  const delivered: Array<PendingThreadSend> = [];
  const rejected: Array<string> = [];
  const timers: Array<() => void> = [];
  const make = (
    outcomes: Array<ThreadSendOutcome>,
    ready: { value: boolean } = { value: true },
    overrides: Partial<ThreadSendOutboxOptions> = {},
  ) =>
    createThreadSendOutbox({
      read: async () => disk.file,
      write: async (contents) => {
        disk.file = contents;
      },
      deliver: async (pending) => {
        delivered.push(pending);
        return outcomes.shift() ?? { _tag: "Delivered" };
      },
      isReady: () => ready.value,
      onRejected: (_pending, message) => rejected.push(message),
      setTimer: (run) => timers.push(run),
      ...overrides,
    });
  return { disk, delivered, rejected, timers, make };
}

describe("createThreadSendOutbox", () => {
  it("resends a send cut off by a restart with the same ids and uploaded attachments", async () => {
    const phone = device();
    const before = phone.make([{ _tag: "Retry" }]);
    expect(await before.track(send)).toBe(true);
    expect(await before.attempt(send, true)).toEqual({ _tag: "Retry" });

    // The app is killed here; a new outbox reads what the old one saved.
    const after = phone.make([]);
    expect(await after.load()).toBe(true);
    expect(after.pending()).toEqual([send]);
    await after.resume();

    expect(phone.delivered).toHaveLength(2);
    const [first, resent] = phone.delivered;
    expect(resent?.messageId).toBe(first?.messageId);
    expect(resent?.commandId).toBe(first?.commandId);
    expect(resent?.attachments).toEqual(send.attachments);
    expect(after.pending()).toEqual([]);
    expect(JSON.parse(phone.disk.file ?? "{}")).toEqual({ sends: [] });
  });

  it("holds a send while disconnected and sends it as soon as the environment is back", async () => {
    const phone = device();
    const ready = { value: true };
    const outbox = phone.make([{ _tag: "Retry" }], ready);
    await outbox.track(send);
    ready.value = false;
    await outbox.attempt(send, true);
    expect(outbox.pending()).toEqual([send]);

    // Backing off still, but the reconnect clears it rather than waiting the delay out.
    ready.value = true;
    await outbox.environmentReady(environmentId);
    expect(phone.delivered.map((pending) => pending.messageId)).toEqual([
      send.messageId,
      send.messageId,
    ]);
    expect(outbox.pending()).toEqual([]);
  });

  it("hands a refused send back once, and not to a composer that still shows it", async () => {
    const phone = device();
    const outbox = phone.make([
      { _tag: "Rejected", message: "Thread archived" },
      { _tag: "Rejected", message: "Thread archived" },
    ]);
    await outbox.track(send);
    expect(await outbox.attempt(send, true)).toEqual({
      _tag: "Rejected",
      message: "Thread archived",
    });
    expect(phone.rejected).toEqual([]);

    await outbox.track(send);
    await outbox.attempt(send);
    expect(phone.rejected).toEqual(["Thread archived"]);
    expect(outbox.pending()).toEqual([]);
  });

  it("leaves the caller its copy when the send cannot be saved", async () => {
    const phone = device();
    const outbox = phone.make([], undefined, {
      write: async () => {
        throw new Error("disk full");
      },
    });
    expect(await outbox.track(send)).toBe(false);
    expect(outbox.pending()).toEqual([]);
  });
});

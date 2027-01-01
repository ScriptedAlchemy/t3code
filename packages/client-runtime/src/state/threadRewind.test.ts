import { describe, expect, it } from "@rstest/core";
import { CommandId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { ThreadStructure } from "./models.ts";
import type { NativeRewindCopy } from "./rewindCopies.ts";
import {
  deriveRevertTurnCounts,
  rewindToUserMessage,
  type RewindTimelineItem,
} from "./threadRewind.ts";

const run1 = RunId.make("run-1");
const run2 = RunId.make("run-2");
const userMessage = (id: string, runId: RunId): RewindTimelineItem => ({
  inherited: false,
  ordinal: undefined,
  runId,
  userMessage: { id: MessageId.make(id), inputIntent: "turn_start" },
});

describe("deriveRevertTurnCounts", () => {
  it("rewinds each user message to the turn before its run, the first to the thread's start", () => {
    const counts = deriveRevertTurnCounts({
      items: [userMessage("m1", run1), userMessage("m2", run2)],
      checkpoints: [],
      threadStartCheckpointAvailable: true,
      availableRevertTurnCounts: new Map([
        [null, 0],
        [run1, 1],
      ]),
    });
    expect([...counts]).toEqual([
      [MessageId.make("m1"), 0],
      [MessageId.make("m2"), 1],
    ]);
  });

  it("offers nothing for a steer, an unsettled run or inherited history", () => {
    const counts = deriveRevertTurnCounts({
      items: [
        { ...userMessage("inherited", run1), inherited: true },
        {
          ...userMessage("steer", run1),
          userMessage: { id: MessageId.make("steer"), inputIntent: "steer" },
        },
        userMessage("running", run2),
      ],
      checkpoints: [],
      threadStartCheckpointAvailable: true,
      availableRevertTurnCounts: new Map([
        [null, 0],
        [run1, 1],
      ]),
      unsettledRunId: run2,
    });
    expect([...counts]).toEqual([]);
  });
});

/** A thread with two settled runs whose rewind to turn 1 the server applies when told to. */
function thread() {
  let projection = {
    thread: { id: "t", activeProviderThreadId: "pt" },
    providerThreads: [{ id: "pt", lastRunOrdinal: 2, firstRunOrdinal: 1 }],
    runs: [
      { id: run1, ordinal: 1, status: "completed" },
      { id: run2, ordinal: 2, status: "completed" },
    ],
  } as unknown as ThreadStructure;
  const listeners = new Set<() => void>();
  return {
    read: () => projection,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    applyRewind: () => {
      projection = {
        ...projection,
        providerThreads: [{ id: "pt", lastRunOrdinal: 1, firstRunOrdinal: 1 }],
        runs: [
          { id: run1, ordinal: 1, status: "completed" },
          { id: run2, ordinal: 2, status: "rolled_back" },
        ],
      } as unknown as ThreadStructure;
      for (const listener of listeners) listener();
    },
  };
}

/** A host copy store in memory, recording what the flow asked of it. */
function copies(options: { readonly failSave?: boolean } = {}) {
  const saved = new Map<string, NativeRewindCopy>();
  const held = new Set<string>();
  const log: string[] = [];
  return {
    saved,
    held,
    log,
    store: {
      erasures: () => 0,
      hold: (id: CommandId, isHeld: boolean) => {
        log.push(`hold ${isHeld}`);
        if (isHeld) held.add(id);
        else held.delete(id);
      },
      save: async (copy: NativeRewindCopy) => {
        log.push("save");
        if (options.failSave) throw new Error("disk full");
        saved.set(copy.commandId, copy);
      },
      remove: async (id: CommandId) => {
        log.push("remove");
        saved.delete(id);
      },
    },
  };
}

const messages = {
  unsaved: (error: unknown) => `Not saved: ${(error as Error).message}`,
  threadChanged: "The thread has changed.",
  timedOut: "Timed out.",
  failed: "Failed.",
};

function rewind(input: {
  readonly copies: ReturnType<typeof copies>;
  readonly thread: ReturnType<typeof thread>;
  readonly revert: (commandId: CommandId) => Promise<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly downloadFiles?: () => Promise<ReadonlyArray<NativeRewindCopy["files"][number]>>;
  readonly putBack?: (copy: NativeRewindCopy) => void;
}) {
  return rewindToUserMessage({
    copies: input.copies.store,
    environmentId: "env",
    threadId: "t",
    message: {
      id: MessageId.make("m2"),
      text: "Fix the build",
      attachments: [],
      runId: run2,
    },
    turnCount: 1,
    restoreFiles: true,
    checkpoint: undefined,
    newCommandId: () => CommandId.make("cmd"),
    downloadFiles:
      input.downloadFiles ?? (async () => [{ name: "a.png", type: "image/png", base64: "AA==" }]),
    revert: async ({ commandId }) =>
      (await input.revert(commandId)) as AsyncResult.Success<unknown, unknown>,
    read: input.thread.read,
    subscribe: input.thread.subscribe,
    putBack: async (copy) => {
      input.putBack?.(copy);
      return null;
    },
    messages,
    timeoutMs: 1_000,
  });
}

describe("rewindToUserMessage", () => {
  it("saves the whole message before asking, then puts it back and releases it", async () => {
    const store = copies();
    const t = thread();
    const asked: CommandId[] = [];
    const put: NativeRewindCopy[] = [];
    const result = await rewind({
      copies: store,
      thread: t,
      revert: async (commandId) => {
        // The copy is already complete in host storage when the server is asked.
        expect(store.saved.get(commandId)?.files).toEqual([
          { name: "a.png", type: "image/png", base64: "AA==" },
        ]);
        asked.push(commandId);
        t.applyRewind();
        return AsyncResult.success(undefined);
      },
      putBack: (copy) => put.push(copy),
    });
    expect(result).toEqual({ status: "rewound", notice: null, unrestored: [], warning: null });
    expect(asked).toEqual([CommandId.make("cmd")]);
    expect(put.map((copy) => copy.message.approvalId)).toEqual(["rewind:m2"]);
    expect(store.log).toEqual(["hold true", "save", "hold false"]);
    expect(store.held.size).toBe(0);
  });

  it("asks nothing when the copy cannot be saved", async () => {
    const store = copies({ failSave: true });
    let asked = 0;
    const result = await rewind({
      copies: store,
      thread: thread(),
      revert: async () => {
        asked += 1;
        return AsyncResult.success(undefined);
      },
    });
    expect(result).toEqual({ status: "failed", error: "Not saved: disk full" });
    expect(asked).toBe(0);
    expect(store.held.size).toBe(0);
  });

  it("saves and asks nothing when an attachment cannot be read", async () => {
    const store = copies();
    let asked = 0;
    const result = await rewind({
      copies: store,
      thread: thread(),
      downloadFiles: async () => {
        throw new Error("Could not restore attachment: a.png");
      },
      revert: async () => {
        asked += 1;
        return AsyncResult.success(undefined);
      },
    });
    expect(result).toEqual({ status: "failed", error: "Could not restore attachment: a.png" });
    expect([asked, store.log]).toEqual([0, []]);
  });

  it("removes the copy when the server refuses", async () => {
    const store = copies();
    const result = await rewind({
      copies: store,
      thread: thread(),
      revert: async () => AsyncResult.failure(Cause.fail(new Error("Checkpoint unavailable"))),
    });
    expect(result).toEqual({ status: "failed", error: "Checkpoint unavailable" });
    expect(store.saved.size).toBe(0);
    expect(store.log).toEqual(["hold true", "save", "remove", "hold false"]);
  });

  it("keeps the copy and puts it back when the reply is lost", async () => {
    const store = copies();
    const put: NativeRewindCopy[] = [];
    const result = await rewind({
      copies: store,
      thread: thread(),
      // A defect: the request may have reached the server, so the rewind may have happened.
      revert: async () => AsyncResult.failure(Cause.die(new Error("Connection lost"))),
      putBack: (copy) => put.push(copy),
    });
    expect(result).toMatchObject({ status: "rewound", warning: "Connection lost" });
    expect(store.saved.has(CommandId.make("cmd"))).toBe(true);
    expect(put).toHaveLength(1);
    expect(store.log).not.toContain("remove");
  });

  it("keeps the copy when the server's dispatch fails after it rewound", async () => {
    const store = copies();
    const t = thread();
    const put: NativeRewindCopy[] = [];
    // The RPC relays the orchestrator's error by name; its tag does not survive the wire.
    const relayed = Object.assign(new Error("Event publish failed"), {
      name: "OrchestratorDispatchError",
    });
    const result = await rewind({
      copies: store,
      thread: t,
      revert: async (commandId) => {
        t.applyRewind();
        return AsyncResult.failure(
          Cause.fail(
            new OrchestrationV2DispatchCommandError({
              commandId,
              commandType: "checkpoint.rollback",
              message: "Event publish failed",
              cause: relayed,
            }),
          ),
        );
      },
      putBack: (copy) => put.push(copy),
    });
    expect(result).toEqual({ status: "failed", error: "Event publish failed" });
    expect(store.saved.has(CommandId.make("cmd"))).toBe(true);
    expect(store.log).not.toContain("remove");
    expect(put).toHaveLength(0);
  });

  it("refuses to start a second rewind of the same thread while one runs", async () => {
    const store = copies();
    const t = thread();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let asked!: () => void;
    const wasAsked = new Promise<void>((resolve) => (asked = resolve));
    const first = rewind({
      copies: store,
      thread: t,
      revert: async () => {
        asked();
        await released;
        t.applyRewind();
        return AsyncResult.success(undefined);
      },
    });
    await wasAsked;
    let secondAsked = 0;
    const second = await rewind({
      copies: store,
      thread: t,
      revert: async () => {
        secondAsked += 1;
        return AsyncResult.success(undefined);
      },
    });
    expect([second, secondAsked]).toEqual([{ status: "busy" }, 0]);
    release();
    expect(await first).toMatchObject({ status: "rewound" });
  });
});

import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { FileSaveCoordinator } from "./fileSaveCoordinator";

function deferred() {
  let resolve!: (result: AtomCommandResult<void, never>) => void;
  const promise = new Promise<AtomCommandResult<void, never>>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("FileSaveCoordinator", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("keeps pending state until an edit made during a write is also saved", async () => {
    rs.useFakeTimers();
    const firstWrite = deferred();
    const persist = rs
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValueOnce(AsyncResult.success(undefined));
    const onPendingChange = rs.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange,
      onConfirmed: rs.fn(),
    });

    coordinator.change("first");
    await rs.advanceTimersByTimeAsync(500);
    coordinator.change("latest");
    await rs.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(1);

    firstWrite.resolve(AsyncResult.success(undefined));
    await rs.runAllTimersAsync();
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("latest");
    expect(onPendingChange.mock.calls.at(-1)).toEqual([false]);

    // Taking an edit back during a write leaves nothing to save after it.
    const thirdWrite = deferred();
    persist.mockReturnValueOnce(thirdWrite.promise);
    coordinator.change("third");
    await rs.advanceTimersByTimeAsync(500);
    coordinator.change("third, more");
    coordinator.change("third");
    thirdWrite.resolve(AsyncResult.success(undefined));
    await rs.runAllTimersAsync();
    expect(persist).toHaveBeenCalledTimes(3);
    expect(onPendingChange.mock.calls.at(-1)).toEqual([false]);
  });

  it("saves an edit made inside the debounce window when the editor closes", async () => {
    rs.useFakeTimers();
    const persist = rs
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: rs.fn(),
      onConfirmed: rs.fn(),
    });

    coordinator.change("unsaved");
    coordinator.dispose();
    await rs.runAllTimersAsync();

    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith("unsaved");
  });

  it("flushes an edit made while a write was in flight when the editor closes", async () => {
    rs.useFakeTimers();
    const inFlight = deferred();
    const persist = rs
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(inFlight.promise)
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: rs.fn(),
      onConfirmed: rs.fn(),
    });

    coordinator.change("first");
    await rs.advanceTimersByTimeAsync(500);
    coordinator.change("latest");
    coordinator.dispose();
    inFlight.resolve(AsyncResult.success(undefined));
    await rs.runAllTimersAsync();

    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("latest");
  });

  it("debounces edits made after a flush instead of writing each one immediately", async () => {
    rs.useFakeTimers();
    const inFlight = deferred();
    const persist = rs
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(inFlight.promise)
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: rs.fn(),
      onConfirmed: rs.fn(),
    });

    coordinator.change("first");
    await rs.advanceTimersByTimeAsync(500);
    coordinator.flush();
    coordinator.change("typed after flush");
    inFlight.resolve(AsyncResult.success(undefined));
    await rs.advanceTimersByTimeAsync(0);
    expect(persist).toHaveBeenCalledTimes(1);

    await rs.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("typed after flush");
  });

  it("leaves the file pending when the latest write fails", async () => {
    rs.useFakeTimers();
    const onPendingChange = rs.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist: rs
        .fn()
        .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("write failed")))),
      onPendingChange,
      onConfirmed: rs.fn(),
    });

    coordinator.change("latest");
    await rs.advanceTimersByTimeAsync(500);
    await Promise.resolve();
    expect(onPendingChange).toHaveBeenCalledWith(true);
    expect(onPendingChange).not.toHaveBeenCalledWith(false);
  });
});

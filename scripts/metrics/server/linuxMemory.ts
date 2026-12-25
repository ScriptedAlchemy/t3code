import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { descendantProcesses, parseLinuxStat } from "../core/run.ts";
import type { MemorySample, SoakRetirement } from "./report.ts";

const bytes = (text: string, field: RegExp, unit = 1) => {
  const value = field.exec(text)?.[1];
  return value === undefined ? null : Number(value) * unit;
};

export function processMemory(status: string, rollup: string) {
  return {
    name: /^Name:\s*(.+)$/m.exec(status)?.[1] ?? null,
    rssBytes:
      bytes(rollup, /^Rss:\s+(\d+) kB$/m, 1024) ?? bytes(status, /^VmRSS:\s+(\d+) kB$/m, 1024),
    pssBytes: bytes(rollup, /^Pss:\s+(\d+) kB$/m, 1024),
    swapBytes: bytes(status, /^VmSwap:\s+(\d+) kB$/m, 1024),
    peakRssBytes: bytes(status, /^VmHWM:\s+(\d+) kB$/m, 1024),
  };
}

export function cgroupMemory(
  stat: string,
  current: string,
  peak: string,
  swap: string,
  swapPeak: string,
) {
  return {
    currentBytes: bytes(current, /^(\d+)$/m),
    peakBytes: bytes(peak, /^(\d+)$/m),
    swapBytes: bytes(swap, /^(\d+)$/m),
    peakSwapBytes: bytes(swapPeak, /^(\d+)$/m),
    anonBytes: bytes(stat, /^anon (\d+)$/m),
    fileBytes: bytes(stat, /^file (\d+)$/m),
  };
}

/**
 * Splits the processes sampled before a thread's retirement into its own, with whether each has
 * exited since, and others that exited meanwhile, such as another thread's idle provider.
 */
export function retirementExits(
  threadId: string,
  before: MemorySample,
  after: MemorySample,
): SoakRetirement | null {
  if (before.children === null || after.children === null) return null;
  const alive = new Map(after.children.map((child) => [child.pid, child.startTicks]));
  const retiring: Array<SoakRetirement["retiring"][number]> = [];
  const unrelatedExits: Array<SoakRetirement["unrelatedExits"][number]> = [];
  for (const { pid, startTicks, threadId: owner } of before.children) {
    if (startTicks === null) continue;
    const exited = alive.get(pid) !== startTicks;
    if (owner === threadId) retiring.push({ pid, startTicks, exited });
    else if (exited) unrelatedExits.push({ pid, startTicks });
  }
  return {
    threadId,
    beforeMs: before.elapsedMs,
    afterMs: after.elapsedMs,
    retiring,
    unrelatedExits,
  };
}

export const linuxMemory = Effect.fn("serverMetrics.linuxMemory")(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  // A short-lived child can disappear or deny smaps access. Keep missing values distinct from zero.
  const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const startOf = (id: number) =>
    read(`/proc/${id}/stat`).pipe(Effect.map((stat) => parseLinuxStat(stat)?.startTicks ?? null));
  // The pid can pass to another process between reads, so counters count only when the start time
  // seen before them still holds after them.
  const processInfo = Effect.fn("serverMetrics.processInfo")(function* (
    id: number,
    startTicks: number | null,
  ) {
    const status = yield* read(`/proc/${id}/status`);
    const rollup = yield* read(`/proc/${id}/smaps_rollup`);
    const cgroupPath = /^0::(\/.*)$/m.exec(yield* read(`/proc/${id}/cgroup`))?.[1] ?? null;
    // The server starts each agent with its thread's id. Nothing else in the environment is kept.
    const threadId =
      (yield* read(`/proc/${id}/environ`))
        .split("\0")
        .find((entry) => entry.startsWith("T3CODE_THREAD_ID="))
        ?.slice("T3CODE_THREAD_ID=".length) || null;
    const same = startTicks !== null && (yield* startOf(id)) === startTicks;
    return {
      pid: id,
      startTicks: same ? startTicks : null,
      threadId: same ? threadId : null,
      cgroupPath: same ? cgroupPath : null,
      ...(same ? processMemory(status, rollup) : processMemory("", "")),
    };
  });
  const serverStart = yield* startOf(pid);
  const server = yield* processInfo(pid, serverStart);
  const group = server.cgroupPath;
  let cgroup = null;
  if (group && !group.split("/").includes("..")) {
    const root = `/sys/fs/cgroup${group}`;
    cgroup = cgroupMemory(
      yield* read(`${root}/memory.stat`),
      yield* read(`${root}/memory.current`),
      yield* read(`${root}/memory.peak`),
      yield* read(`${root}/memory.swap.current`),
      yield* read(`${root}/memory.swap.peak`),
    );
  }
  const children = yield* descendantProcesses(pid).pipe(
    Effect.flatMap((found) =>
      Effect.forEach(found, (child) => processInfo(child.pid, child.startTicks), {
        concurrency: 4,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );
  return { server, children, cgroup };
});

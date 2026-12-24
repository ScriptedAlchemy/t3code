import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { descendantsOf } from "../core/run.ts";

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
    peakRssBytes: bytes(status, /^VmHWM:\s+(\d+) kB$/m, 1024),
  };
}

export function cgroupMemory(stat: string, current: string, peak: string) {
  return {
    currentBytes: bytes(current, /^(\d+)$/m),
    peakBytes: bytes(peak, /^(\d+)$/m),
    anonBytes: bytes(stat, /^anon (\d+)$/m),
    fileBytes: bytes(stat, /^file (\d+)$/m),
  };
}

export const linuxMemory = Effect.fn("serverMetrics.linuxMemory")(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  // A short-lived child can disappear or deny smaps access. Keep missing values distinct from zero.
  const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const processInfo = (id: number) =>
    Effect.gen(function* () {
      const status = yield* read(`/proc/${id}/status`);
      const rollup = yield* read(`/proc/${id}/smaps_rollup`);
      return { pid: id, ...processMemory(status, rollup) };
    });
  const server = yield* processInfo(pid);
  const group = /^0::(\/.*)$/m.exec(yield* read(`/proc/${pid}/cgroup`))?.[1];
  let cgroup = null;
  if (group && !group.split("/").includes("..")) {
    const root = `/sys/fs/cgroup${group}`;
    cgroup = cgroupMemory(
      yield* read(`${root}/memory.stat`),
      yield* read(`${root}/memory.current`),
      yield* read(`${root}/memory.peak`),
    );
  }
  const children = yield* descendantsOf(pid).pipe(
    Effect.flatMap((ids) => Effect.forEach(ids, processInfo, { concurrency: 4 })),
    Effect.orElseSucceed(() => null),
  );
  return { server, children, cgroup };
});

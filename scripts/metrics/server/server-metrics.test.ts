import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect } from "@rstest/core";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { cgroupMemory, linuxMemory, processMemory } from "./linuxMemory.ts";
import { compareMetrics, type ServerMetrics } from "./report.ts";

type Quiet = {
  cpuPct: number;
  wakeupsPerSec: number | null;
  rssPeakMB: number;
  loopDelayP99Ms?: number;
  loopDelayMaxMs?: number;
  gcPauseMs?: number;
};
const loopAtRest = {
  loopDelayP50Ms: 0.1,
  loopDelayP99Ms: 1.5,
  loopDelayMaxMs: 8,
  gcCount: 12,
  gcPauseMs: 6,
};
const meta = { commit: "abc", platform: "linux-x64", noAgentScope: true };
const quietRuns = (...runs: Quiet[]) =>
  ({
    meta,
    runs: runs.map((quiet) => ({
      quiet: { ...loopAtRest, ...quiet, rssMB: 500, heapAfterGcMB: 200 },
    })),
  }) satisfies ServerMetrics;
const base: Quiet = { cpuPct: 0.3, wakeupsPerSec: 7, rssPeakMB: 500 };
const cpuRuns = (...values: number[]) =>
  quietRuns(...values.map((cpuPct) => ({ ...base, cpuPct })));

// Fixed floors, so these cases test how compare gates rather than the calibrated table.
const gatedRules = [
  { pattern: /cpuPct$/, floor: 1, gate: true },
  { pattern: /wakeupsPerSec$/, floor: 20, gate: true },
  { pattern: /MB$/, floor: 15, gate: true },
  { pattern: /loopDelayP99Ms$/, floor: 5, gate: true },
  { pattern: /loopDelayMaxMs$/, floor: 20, gate: true },
  { pattern: /gcPauseMs$/, floor: 10, gate: true },
  { pattern: /./, floor: 300, gate: true },
];

describe("compareMetrics", () => {
  it.each([
    ["a CPU jump past both the percentage and the floor", { cpuPct: 18.6 }, ["quiet.cpuPct"], []],
    ["a large relative change under the 1 point CPU floor", { cpuPct: 0.9 }, [], []],
    [
      "an improvement past the floors",
      { cpuPct: 0.1, wakeupsPerSec: 7, rssPeakMB: 400 },
      [],
      ["quiet.rssPeakMB"],
    ],
  ])("one run each: %s", (_name, change, regressed, improved) => {
    const result = compareMetrics(
      quietRuns(base),
      quietRuns({ ...base, ...change }),
      10,
      gatedRules,
    );
    expect(result.regressed).toEqual(regressed);
    expect(result.improved).toEqual(improved);
  });

  it("flags repeated runs only when the whole interval clears the limit", () => {
    const steady = cpuRuns(26.1, 27.4, 25.8);
    const fixed = cpuRuns(2.2, 2.5, 2.1);
    expect(compareMetrics(steady, fixed, 10, gatedRules).improved).toContain("quiet.cpuPct");
    expect(compareMetrics(fixed, steady, 10, gatedRules).regressed).toContain("quiet.cpuPct");
    // The medians differ by 2.8 points, past the floor, but a resampled median can match.
    expect(compareMetrics(fixed, cpuRuns(2.2, 5, 9), 10, gatedRules).regressed).toEqual([]);
  });
});

describe("compareMetrics on working throughput", () => {
  const working = (turnsPerMin: number) =>
    ({
      meta,
      runs: [
        {
          working: {
            active: {
              "20": {
                ...loopAtRest,
                cpuPct: 90,
                wakeupsPerSec: 1_600,
                rssPeakMB: 700,
                rssMB: 560,
                heapAfterGcMB: 218,
                turnsPerMin,
                toRequestMs: { median: 4_000, p90: 9_000 },
                turnEndMs: { median: 16_000, p90: 25_000 },
                turnMs: { median: 24_000, p90: 36_000 },
              },
            },
            heapMBPerThread: 0.2,
            rssMBPerThread: 0.8,
            cpuPctPerThread: 0,
            loopDelayP99MsPerThread: 0,
          },
        },
      ],
    }) satisfies ServerMetrics;
  const rules = [{ pattern: /turnsPerMin$/, floor: 2, gate: true }];
  it.each([["fewer turns a minute", 20, ["working.active.20.turnsPerMin"], []]])(
    "%s",
    (_name, turnsPerMin, regressed, improved) => {
      const result = compareMetrics(working(33), working(turnsPerMin), 5, rules);
      expect(result.regressed).toEqual(regressed);
      expect(result.improved).toEqual(improved);
    },
  );
});

describe("Linux process and service memory", () => {
  it.effect("reads the current process from procfs on Linux", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const sample = yield* linuxMemory(yield* HostProcess.ProcessId);
      expect(sample.server.rssBytes).toBeGreaterThan(0);
      expect(sample.children).not.toBeNull();
      if (sample.server.pssBytes !== null) {
        expect(sample.server.pssBytes).toBeGreaterThan(0);
        expect(sample.server.pssBytes).toBeLessThanOrEqual(sample.server.rssBytes!);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops counters read from a process that reused a child's pid", () => {
    const stat = (pid: number, parent: number, start: number) =>
      `${pid} (node) S ${parent} ${"0 ".repeat(17)}${start} 0`;
    let childReads = 0;
    return Effect.gen(function* () {
      const { server, children } = yield* linuxMemory(10);
      expect(server).toMatchObject({ startTicks: 50, threadId: "thread-a", rssBytes: 4096 });
      expect(children).toEqual([
        {
          pid: 11,
          startTicks: null,
          threadId: null,
          cgroupPath: null,
          name: null,
          rssBytes: null,
          pssBytes: null,
          peakRssBytes: null,
          swapBytes: null,
        },
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          FileSystem.layerNoop({
            readDirectory: () => Effect.succeed(["10", "11"]),
            readFileString: (file) =>
              Effect.sync(() => {
                if (file === "/proc/10/stat") return stat(10, 1, 50);
                if (file === "/proc/11/stat") return stat(11, 10, childReads++ === 0 ? 100 : 200);
                if (file.endsWith("/environ")) return "HOME=/bench\0T3CODE_THREAD_ID=thread-a\0";
                return file.endsWith("/status") ? "Name:\tnode\nVmRSS: 4 kB\n" : "";
              }),
          }),
        ),
      ),
    );
  });

  it("distinguishes shared pages, file cache and inaccessible counters", () => {
    const status = "Name:\tclaude\nVmHWM:   4500 kB\nVmRSS: 4000 kB\nVmSwap: 320 kB\n";
    expect(processMemory(status, "Rss: 4100 kB\nPss: 3500 kB\nPss_Anon: 1700 kB\n")).toEqual({
      name: "claude",
      rssBytes: 4100 * 1024,
      pssBytes: 3500 * 1024,
      swapBytes: 320 * 1024,
      peakRssBytes: 4500 * 1024,
    });
    expect(processMemory(status, "")).toMatchObject({ rssBytes: 4000 * 1024, pssBytes: null });
    expect(processMemory("", "")).toMatchObject({
      rssBytes: null,
      pssBytes: null,
      swapBytes: null,
    });
    expect(
      cgroupMemory("inactive_file 42\nfile 123\nanon 0\n", "150\n", "", "0\n", "4096\n"),
    ).toEqual({
      currentBytes: 150,
      swapBytes: 0,
      peakSwapBytes: 4096,
      peakBytes: null,
      fileBytes: 123,
      anonBytes: 0,
    });
  });
});

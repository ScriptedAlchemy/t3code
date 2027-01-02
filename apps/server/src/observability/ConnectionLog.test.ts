// oxlint-disable effecttsgo/node-builtin-import -- reads back the log file the service wrote in a temp dir, synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect } from "@rstest/core";
import { it as effectIt } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import * as ConnectionLog from "./ConnectionLog.ts";
import { countRefusal, flushRefusals, type RefusalCounts } from "./connectionLogRules.ts";

const tempDirectories: string[] = [];
afterEach(() => {
  for (const directory of tempDirectories.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

effectIt.layer(NodeServices.layer)("connection log", (it) => {
  it.effect("records each connection from open to close, and a refused retry loop as counts", () =>
    Effect.gen(function* () {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-connections-"));
      tempDirectories.push(directory);
      const filePath = NodePath.join(directory, "connections.ndjson");
      const app = { surface: "mobile", connectionMethod: "direct", userAgent: "T3CodePreview/1" };
      const page = { userAgent: "Mozilla/5.0 (iPhone) Mobile/15E148" };
      yield* Effect.gen(function* () {
        const log = yield* ConnectionLog.ConnectionLog;
        yield* log.during(app, () => undefined, TestClock.adjust("19 minutes"));
        yield* log.during(app, () => "session-ended", Effect.void);
        const failed = yield* Effect.exit(
          log.during(app, () => undefined, Effect.fail({ _tag: "SocketError" })),
        );
        expect(Exit.isFailure(failed)).toBe(true);
        // A page with no session is refused, retries, and is refused again.
        yield* Effect.forEach([1, 2, 3, 4, 5], () => log.refused(page, 401, "missing_credential"));
        yield* log.refused(app, 426, "orchestration_protocol_incompatible");
        yield* TestClock.adjust("61 seconds");
        yield* log.refused(page, 401, "missing_credential");
        yield* log.refused(page, 401, "missing_credential");
      }).pipe(Effect.provide(ConnectionLog.layerWith({ filePath })));

      const lines = NodeFS.readFileSync(filePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { time: string } & Record<string, unknown>);
      expect(lines.every(({ time }) => !Number.isNaN(Date.parse(time)))).toBe(true);
      const mobile = { client: "mobile", via: "direct", userAgent: "T3CodePreview/1" };
      const refusedPage = {
        event: "refused",
        status: 401,
        reason: "missing_credential",
        client: "unknown",
        userAgent: page.userAgent,
      };
      expect(lines.map(({ time: _time, ...line }) => line)).toEqual([
        { event: "opened", id: 1, ...mobile },
        { event: "closed", id: 1, ...mobile, durationMs: 19 * 60_000, reason: "socket-closed" },
        { event: "opened", id: 2, ...mobile },
        { event: "closed", id: 2, ...mobile, durationMs: 0, reason: "session-ended" },
        { event: "opened", id: 3, ...mobile },
        { event: "closed", id: 3, ...mobile, durationMs: 0, reason: "failed:SocketError" },
        { ...refusedPage, count: 1 },
        {
          event: "refused",
          status: 426,
          reason: "orchestration_protocol_incompatible",
          ...mobile,
          count: 1,
        },
        // The burst's four repeats, written together when their minute ended.
        { ...refusedPage, count: 4 },
        // A new minute: the first is written at once, and the server stopping writes the rest.
        { ...refusedPage, count: 1 },
        { ...refusedPage, count: 1 },
      ]);
    }),
  );

  it("counts every refusal exactly once, whenever it is written", () => {
    let counts: RefusalCounts = new Map();
    let written = 0;
    const refuse = (now: number) => {
      const counted = countRefusal(counts, "page", now);
      counts = counted.counts;
      written += counted.line?.count ?? 0;
    };
    for (const now of [0, 1_000, 59_999, 60_000, 60_001, 200_000]) refuse(now);
    const flushed = flushRefusals(counts, 200_000, true);
    written += flushed.lines.reduce((sum, line) => sum + line.count, 0);
    expect(written).toBe(6);
    expect(flushed.counts.size).toBe(0);
    expect(ConnectionLog.connectionEndReason(Exit.interrupt(1), undefined)).toBe("interrupted");
  });
});

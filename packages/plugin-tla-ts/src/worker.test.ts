import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { makeChecker } from "./checker.ts";
import {
  TlaReport,
  TlaSnapshot,
  describe as describeResult,
  itemsCurrent,
  reportItems,
} from "./model.ts";
import { serve } from "./worker.ts";

const failing = `let n = 0;
export function inc() { if (n < 2) n++; }
export function small() { return n < 2; }
`;
const fixed = failing.replace("n < 2) n++", "n < 1) n++");
const encoder = new TextEncoder();
const decodeReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Int, value: Schema.Unknown })),
);

const session = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const stdin = yield* Queue.unbounded<Uint8Array>();
  const stdout = yield* Queue.unbounded<string>();
  const stdio = Stdio.layerTest({
    stdin: Stream.fromQueue(stdin),
    stdout: () => Sink.forEach((chunk) => Queue.offer(stdout, String(chunk))),
  });
  yield* Effect.forkScoped(serve.pipe(Effect.provide(stdio)));
  const send = (value: unknown) => Queue.offer(stdin, encoder.encode(JSON.stringify(value) + "\n"));
  yield* send({ format: 1, project: { workspaceRoot: root }, input: null });
  let id = 0;
  const request = Effect.fn("test.request")(function* (action: "check" | "revalidate") {
    yield* send({ id: ++id, worktreePath: null, input: { action } });
    const reply = decodeReply((yield* Queue.take(stdout)).trimEnd());
    expect(reply.id).toBe(id);
    return reply.value;
  });
  const models = path.join(root, "tla");
  return {
    root,
    models,
    write: (name: string, source: string) =>
      fs
        .makeDirectory(models, { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(path.join(models, name), source))),
    check: request("check").pipe(Effect.flatMap(Schema.decodeUnknownEffect(TlaReport))),
    revalidate: request("revalidate").pipe(Effect.flatMap(Schema.decodeUnknownEffect(TlaSnapshot))),
  };
});

// Each rule this repository's models guard, with the shortest trace once its switches are off.
const guards = [
  {
    model: "delegated-stop.tla.ts",
    off: ["CLEANUP_ACTS_PAST_LATER_WORK"],
    property: "stopReachesSource",
    steps: ["commitStop(TRUE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["CLEANUP_INTERRUPTS_SOURCE"],
    property: "stopReachesSource",
    steps: ["commitStop(TRUE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["CLEANUP_MARKS_SETTLED_SOURCE"],
    property: "stoppedSourceCannotDelegate",
    steps: [
      "commitStop(TRUE,FALSE)",
      "sendLaterWork",
      "completeSource",
      "reportBackgroundWork",
      "holdLaterWork",
      "runCleanup",
      "delegateLocally",
    ],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["STOP_MARKS_REMOTE_SOURCE", "CLEANUP_MARKS_SETTLED_SOURCE"],
    property: "stoppedSourceCannotDelegate",
    steps: [
      "commitStop(TRUE,TRUE)",
      "sendLaterWork",
      "completeSource",
      "runCleanup",
      "followUpRemotely",
    ],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["CLEANUP_REQUIRES_SCOPE"],
    property: "laterWorkIsUntouched",
    steps: ["commitStop(FALSE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "delegated-stop.tla.ts",
    off: ["INTERRUPT_SPARES_LATER_STEERS"],
    property: "laterSteerIsKept",
    steps: [
      "commitStop(TRUE,FALSE)",
      "completeSource",
      "sendLaterWork",
      "parkSteerForLaterWork",
      "runCleanup",
    ],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["STOP_MARKS_CHILD"],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(FALSE,FALSE)", "restartServer", "resumeSource"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["STOP_HOLDS_QUEUE"],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(FALSE,TRUE)", "completeSource", "startQueued"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["STOP_CLOSES_WAKES"],
    property: "stoppedChildStaysStopped",
    steps: ["commitStop(TRUE,FALSE)", "completeSource", "finishGrandchild"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["CLEANUP_SPARES_LATER_WORK"],
    property: "laterWorkIsUntouched",
    steps: ["commitStop(FALSE,FALSE)", "sendLaterWork", "runCleanup"],
  },
  {
    model: "stop-commit.tla.ts",
    off: ["RETRY_REOPENS"],
    property: "retriedRunCanDelegate",
    steps: ["commitStop(FALSE,FALSE)", "deliverInterrupt", "retrySource"],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["RETRY_LIFTS_LIMIT"],
    property: "retriedRunCanDelegate",
    steps: ["stopThread", "retryPreparation", "startPreparedRun"],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["RETRY_CANCELS_MARKER"],
    property: "retriedRunCanDelegate",
    steps: ["stopThread", "retryPreparation", "startPreparedRun"],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["RETRY_SPARES_LATER_RUNS"],
    property: "stoppedWorkNeverStarts",
    steps: [
      "stopThread",
      "sendLaterMessage",
      "delegate",
      "completeRun",
      "retryPreparation",
      "stopThread",
      "retryPreparation",
      "startWork",
    ],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["RETRY_NEEDS_ENDED_RUN"],
    property: "onlyAnEndedPreparationIsRetried",
    steps: ["retryPreparation"],
  },
  {
    model: "stop-retry.tla.ts",
    off: ["STOP_RAISES_LIMIT"],
    property: "stoppedWorkNeverStarts",
    steps: [
      "stopThread",
      "sendLaterMessage",
      "delegate",
      "completeRun",
      "retryPreparation",
      "stopThread",
      "startWork",
    ],
  },
  {
    model: "summary-opt-out.tla.ts",
    off: ["CHECKS_BEFORE_CALL"],
    property: "callsOnlyWhileOn",
    steps: ["startPass", "setSummaries(FALSE)", "callModel"],
  },
  {
    model: "summary-opt-out.tla.ts",
    off: ["CHECKS_BEFORE_SAVE"],
    property: "savesOnlyWhileOn",
    steps: ["startPass", "callModel", "setSummaries(FALSE)", "receiveReply(TRUE)", "saveSummary"],
  },
  {
    model: "task-cancel.tla.ts",
    off: ["KEEPS_PERSONS_MESSAGES"],
    property: "personsMessageIsKept",
    steps: ["editOlder", "cancelTask"],
  },
  {
    model: "task-cancel.tla.ts",
    off: ["DETACHES_EVERY_KEPT_MESSAGE"],
    property: "keptMessageLeavesTheTask",
    steps: ["editOlder", "cancelTask", "runOlder"],
  },
  {
    model: "task-cancel.tla.ts",
    off: ["REMOVES_IN_COMMIT"],
    property: "cancelledTaskEnds",
    steps: ["cancelTask", "editNewer", "removeQueued"],
  },
];

const layer = Layer.merge(NodeServices.layer, NodeCrypto.layerDigest);
const options = { timeout: 60_000 };

it.layer(layer)("TLA-ts worker", (it) => {
  it.effect(
    "is quiet without a tla folder",
    () =>
      Effect.gen(function* () {
        const { check, revalidate } = yield* session;
        const report = yield* check;
        expect(report).toMatchObject({ models: [], omitted: 0 });
        expect(reportItems(report)).toEqual([]);
        expect((yield* revalidate).revision).toBe(report.revision);
      }).pipe(Effect.scoped),
    options,
  );

  it.effect(
    "reports a violation, its correction, and the violation again",
    () =>
      Effect.gen(function* () {
        const { write, check } = yield* session;
        yield* write("counter.tla.ts", failing);
        const failed = yield* check;
        expect(failed.models).toEqual([
          expect.objectContaining({
            name: "counter.tla.ts",
            status: "violation",
            kind: "invariant-violation",
            property: "small",
            steps: ["inc", "inc"],
            omittedSteps: 0,
            states: 3,
          }),
        ]);
        expect(reportItems(failed)[0]?.text).toBe(
          "TLA-ts tla/counter.tla.ts violates `small` after inc → inc (invariant-violation, 3 states, depth 3).",
        );

        yield* write("counter.tla.ts", fixed);
        const corrected = yield* check;
        expect(corrected.models[0]).toMatchObject({ status: "checked", states: 2 });
        expect(corrected.revision).not.toBe(failed.revision);

        yield* write("counter.tla.ts", failing);
        const again = yield* check;
        expect(again).toEqual(failed);
      }).pipe(Effect.scoped),
    options,
  );

  it.effect(
    "revalidates by digest after an external edit",
    () =>
      Effect.gen(function* () {
        const { write, check, revalidate } = yield* session;
        yield* write("counter.tla.ts", failing);
        const report = yield* check;
        const items = reportItems(report);
        expect(itemsCurrent(yield* revalidate, items)).toBe(true);

        yield* write("counter.tla.ts", fixed);
        const edited = yield* revalidate;
        expect(edited.revision).not.toBe(report.revision);
        expect(itemsCurrent(edited, items)).toBe(false);
      }).pipe(Effect.scoped),
    options,
  );

  it.effect(
    "never passes a model without checks, and keeps initial and invalid verdicts",
    () =>
      Effect.gen(function* () {
        const { write, check } = yield* session;
        yield* write("a-toggle.tla.ts", "let a = false;\nexport function change() { a = !a; }\n");
        yield* write("b-initial.tla.ts", failing.replace("let n = 0", "let n = 5"));
        yield* write("c-broken.tla.ts", "let n = 0;\nexport function wow(!{\n");
        const { models } = yield* check;
        expect(models.map((model) => [model.name, model.status])).toEqual([
          ["a-toggle.tla.ts", "inconclusive"],
          ["b-initial.tla.ts", "violation"],
          ["c-broken.tla.ts", "invalid"],
        ]);
        expect(models[0]).toMatchObject({ reason: "no-properties", states: 2 });
        expect(models[1]).toMatchObject({ steps: [], property: "small" });
        expect(models[2]).toMatchObject({ reason: "compile", line: 2 });
        expect(describeResult(models[1]!)).toContain("in the initial state");
        expect(reportItems({ revision: "0".repeat(64), models, omitted: 0 })[0]?.sourceId).toBe(
          "tla-ts/model/b-initial.tla.ts",
        );
      }).pipe(Effect.scoped),
    options,
  );

  it.effect(
    "reads only bounded standalone files and never passes over an unreadable one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, models, write, check } = yield* session;
        for (let index = 0; index < 9; index++) yield* write(`m${index}.tla.ts`, fixed);
        yield* write("notes.ts", failing);
        yield* write("huge.tla.ts", `// ${"x".repeat(70_000)}\n`);
        yield* fs.makeDirectory(path.join(models, "nested"));
        yield* fs.writeFileString(path.join(models, "nested", "deep.tla.ts"), failing);
        yield* fs.writeFileString(path.join(root, "outside.tla.ts"), failing);
        yield* fs.symlink(path.join(root, "outside.tla.ts"), path.join(models, "linked.tla.ts"));
        const report = yield* check;
        expect(report.models.map((model) => model.name)).toEqual([
          "huge.tla.ts",
          "linked.tla.ts",
          "m0.tla.ts",
          "m1.tla.ts",
          "m2.tla.ts",
          "m3.tla.ts",
          "m4.tla.ts",
          "m5.tla.ts",
        ]);
        expect(report.models[0]).toMatchObject({ status: "invalid", reason: "too-large" });
        expect(report.models[1]).toMatchObject({ status: "invalid", reason: "unreadable" });
        expect(report.omitted).toBe(3);
        expect(reportItems(report).at(-1)).toMatchObject({
          sourceId: "tla-ts/omitted",
          sourceRevision: "3",
        });
      }).pipe(Effect.scoped),
    options,
  );

  it.effect(
    "this repository's models all pass, and each fails once a guarded rule is off",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* path.fromFileUrl(new URL("../../..", import.meta.url));
        const checker = yield* makeChecker;
        const report = yield* checker.check(root);
        const files = yield* fs.readDirectory(path.join(root, "tla"));
        expect(files.toSorted()).toEqual(report.models.map(({ name }) => name));
        expect(report.models.map(({ name, status }) => [name, status])).toEqual(
          [...new Set(guards.map(({ model }) => model))].map((name) => [name, "checked"]),
        );

        const { write, check } = yield* session;
        for (const { model, off, property, steps } of guards) {
          const source = yield* fs.readFileString(path.join(root, "tla", model));
          const mutant = off.reduce((text, rule) => {
            const on = `const ${rule}: boolean = true;`;
            expect(text).toContain(on);
            return text.replace(on, `const ${rule}: boolean = false;`);
          }, source);
          yield* write("mutant.tla.ts", mutant);
          expect((yield* check).models, off.join()).toEqual([
            expect.objectContaining({ status: "violation", property, steps }),
          ]);
        }
      }).pipe(Effect.scoped),
    options,
  );
});

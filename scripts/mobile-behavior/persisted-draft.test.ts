// oxlint-disable effecttsgo/node-builtin-import -- Observes actual fs.watch lifetime and checks natural child-process exit.
import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { waitForPersistedDrafts, waitPersistedDraft } from "./persisted-draft.ts";

const expected = { text: "Keep this original native draft.", context: null };
const key = "environment:retained-thread";

it.effect("Android disk observation waits for the retained and unrelated drafts together", () =>
  Effect.gen(function* () {
    const otherKey = "environment:other-thread";
    const other = { text: "Keep the unrelated draft.", context: null };
    const started = yield* Deferred.make<void>();
    let drafts = { [key]: expected, [otherKey]: { ...other, text: "Earlier draft" } };
    const observe = Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined);
      return drafts;
    });
    const waiting = yield* waitForPersistedDrafts(observe, {
      [key]: expected,
      [otherKey]: other,
    }).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(started);
    expect(waiting.pollUnsafe()).toBeUndefined();
    drafts = { [key]: expected, [otherKey]: other };
    yield* TestClock.adjust("250 millis");
    expect(yield* Fiber.join(waiting)).toEqual(drafts);
  }).pipe(Effect.scoped),
);

const fixture = Effect.fn("persistedDraft.fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-persisted-draft-" });
  const draftDirectory = path.join(directory, "Documents/composer-drafts");
  yield* fs.makeDirectory(draftDirectory, { recursive: true });
  const watches: Array<{ watcher: NodeFS.FSWatcher; closed: boolean }> = [];
  const nativeFS: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
  const { watch } = nativeFS;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const spy = vi.spyOn(nativeFS, "watch").mockImplementation((...args) => {
        const watcher = watch(...args);
        const observation = { watcher, closed: false };
        const close = watcher.close.bind(watcher);
        watcher.close = () => {
          observation.closed = true;
          close();
        };
        watches.push(observation);
        return watcher;
      });
      NodeModule.syncBuiltinESMExports();
      return spy;
    }),
    (spy) =>
      Effect.sync(() => {
        for (const observation of watches) observation.watcher.close();
        spy.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }),
  );
  return {
    directory,
    watches,
    publish: (draft: { readonly text: string; readonly context?: unknown } = expected) =>
      Effect.gen(function* () {
        const temporary = path.join(draftDirectory, "drafts.json.tmp");
        yield* fs.writeFileString(temporary, JSON.stringify({ drafts: { [key]: draft } }));
        yield* fs.rename(temporary, path.join(draftDirectory, "drafts.json"));
      }),
  };
});

it.layer(NodeServices.layer)("native draft persistence", (it) => {
  it.effect("releases the watcher when the exact persisted draft already exists", () =>
    Effect.gen(function* () {
      const state = yield* fixture();
      yield* state.publish();
      yield* waitPersistedDraft(state.directory, key, expected);
      expect(state.watches).toHaveLength(1);
      expect(state.watches[0]!.closed).toBe(true);
    }),
  );

  it.effect.each(["delivered", "missed"] as const)(
    "releases the watcher after atomic replacement with a %s notification",
    (notification) =>
      Effect.gen(function* () {
        const state = yield* fixture();
        const waiting = yield* waitPersistedDraft(state.directory, key, expected).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        expect(state.watches).toHaveLength(1);
        expect(state.watches[0]!.closed).toBe(false);
        const { watcher } = state.watches[0]!;
        expect(watcher.listenerCount("change")).toBeGreaterThan(0);
        if (notification === "missed") watcher.removeAllListeners("change");
        yield* state.publish();
        if (notification === "missed") {
          expect(waiting.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("15 seconds");
        } else {
          watcher.emit("change", "rename", "drafts.json");
        }
        yield* Fiber.join(waiting);
        expect(state.watches[0]!.closed).toBe(true);
      }),
  );

  it.effect.each([
    { text: "A different draft.", context: null },
    { text: expected.text, context: { version: 1, records: [] } },
  ])("keeps the exact persistence condition and releases on its deadline: %j", (draft) =>
    Effect.gen(function* () {
      const state = yield* fixture();
      yield* state.publish(draft);
      const waiting = yield* waitPersistedDraft(state.directory, key, expected).pipe(
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("14 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      expect(state.watches[0]!.closed).toBe(false);
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(waiting)).message).toBe(`The real draft ${key} did not persist.`);
      expect(state.watches[0]!.closed).toBe(true);
    }),
  );

  it.effect("releases the watcher when its caller stops waiting", () =>
    Effect.gen(function* () {
      const state = yield* fixture();
      const waiting = yield* waitPersistedDraft(state.directory, key, expected).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      expect(state.watches[0]!.closed).toBe(false);
      yield* Fiber.interrupt(waiting);
      expect(state.watches[0]!.closed).toBe(true);
    }),
  );
});

it.live("exits naturally after successful immediate and rename persistence barriers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const node = yield* HostProcess.ExecutablePath;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-persistence-exit-" });
    const draftDirectory = path.join(directory, "Documents/composer-drafts");
    yield* fs.makeDirectory(draftDirectory, { recursive: true });
    yield* fs.writeFileString(
      path.join(draftDirectory, "drafts.json"),
      JSON.stringify({ drafts: { [key]: expected } }),
    );
    const source = `
      import * as fs from "node:fs";
      import * as Effect from "effect/Effect";
      import * as Fiber from "effect/Fiber";
      import { waitPersistedDraft } from ${JSON.stringify(new URL("./persisted-draft.ts", import.meta.url).href)};
      const directory = ${JSON.stringify(directory)};
      const draftDirectory = ${JSON.stringify(draftDirectory)};
      const expected = ${JSON.stringify(expected)};
      const key = ${JSON.stringify(key)};
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        yield* waitPersistedDraft(directory, key, expected);
        const next = { ...expected, text: expected.text + " Inserted note." };
        const waiting = yield* waitPersistedDraft(directory, key, next).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        fs.writeFileSync(draftDirectory + "/drafts.json.tmp", JSON.stringify({ drafts: { [key]: next } }));
        fs.renameSync(draftDirectory + "/drafts.json.tmp", draftDirectory + "/drafts.json");
        yield* Fiber.join(waiting);
      })));
      console.log("Both native persistence barriers completed.");
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(node, ["--input-type=module", "--eval", source], {
        cwd: import.meta.dirname,
        stdin: "ignore",
        killSignal: "SIGKILL",
      }),
    );
    const [stdout, stderr, code] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr)),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    expect({ stderr, code: Number(code) }).toEqual({ stderr: "", code: 0 });
    expect(stdout.trim()).toBe("Both native persistence barriers completed.");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

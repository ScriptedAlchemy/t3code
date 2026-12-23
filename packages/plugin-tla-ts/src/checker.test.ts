import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { makeChecker } from "./checker.ts";

it.effect("keeps verdicts and slow models for the next worker and ignores a corrupt file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const cache = yield* fs.makeTempDirectoryScoped();
    const stored = path.join(cache, "results.json");
    yield* fs.makeDirectory(path.join(root, "tla"));
    yield* fs.writeFileString(
      path.join(root, "tla", "counter.tla.ts"),
      "let n = 0;\nexport function inc() { n = 1; }\nexport function zero() { return n === 0; }\n",
    );
    const checkIn = (checkout: string) =>
      Effect.gen(function* () {
        const checker = yield* makeChecker;
        yield* checker.restore(cache);
        return yield* checker.check(checkout);
      }).pipe(Effect.scoped);
    const check = checkIn(root);

    const first = yield* check;
    expect(first.models).toEqual([
      expect.objectContaining({ status: "violation", property: "zero", steps: ["inc"], states: 2 }),
    ]);

    // Only a verdict read back from the file can carry this count.
    const contents = yield* fs.readFileString(stored);
    yield* fs.writeFileString(stored, contents.replace('"states":2', '"states":99'));
    expect((yield* check).models).toEqual([expect.objectContaining({ states: 99 })]);

    yield* fs.writeFileString(stored, contents.slice(1));
    expect(yield* check).toEqual(first);
    expect(yield* fs.readFileString(stored)).toBe(contents);

    const { checker } = JSON.parse(contents);
    const { name, revision } = first.models[0]!;
    const explored = { states: 0, depth: 0 };
    const slow = { name, revision, status: "inconclusive", reason: "timeout", ...explored };
    yield* fs.writeFileString(stored, JSON.stringify({ checker, results: [slow] }));
    const other = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(path.join(other, "tla"));
    yield* fs.writeFileString(path.join(other, "tla", "quick.tla.ts"), "let n = 0;\n");
    yield* checkIn(other);
    // The next worker must still know to run the slow model last.
    expect(JSON.parse(yield* fs.readFileString(stored)).results).toContainEqual(slow);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))),
);

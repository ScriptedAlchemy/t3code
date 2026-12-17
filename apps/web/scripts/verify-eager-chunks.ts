#!/usr/bin/env node
// Fails when Rsbuild splits the files needed to start the app into too many chunks.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";

// Rsbuild loads 33 chunks across the HTML entry and its initial application import.
const maxEagerChunks = 40;

const Manifest = Schema.Record(
  Schema.String,
  Schema.Struct({
    file: Schema.String,
    imports: Schema.optional(Schema.Array(Schema.String)),
  }),
);
type Manifest = typeof Manifest.Type;
const decodeManifest = Schema.decodeEffect(Schema.fromJsonString(Manifest));

export class ManifestReadError extends Schema.TaggedError<ManifestReadError>()(
  "ManifestReadError",
  { manifestPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `No build manifest at ${this.manifestPath}. Run the web build first.`;
  }
}

export class MissingManifestEntryError extends Schema.TaggedError<MissingManifestEntryError>()(
  "MissingManifestEntryError",
  { entryKey: Schema.String },
) {
  override get message(): string {
    return `The build manifest has no entry for ${this.entryKey}.`;
  }
}

export class EagerChunkBudgetError extends Schema.TaggedError<EagerChunkBudgetError>()(
  "EagerChunkBudgetError",
  { files: Schema.Array(Schema.String), budget: Schema.Number },
) {
  override get message(): string {
    return [
      `The app loads ${this.files.length} chunks at startup, over the budget of ${this.budget}:`,
      ...this.files.map((file) => `  ${file}`),
    ].join("\n");
  }
}

export const eagerChunkFiles = Effect.fn("verifyEagerChunks.eagerChunkFiles")(function* (
  manifest: Manifest,
) {
  const eager = new Set<string>();
  const pending = ["src/main.tsx"];
  for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
    if (eager.has(key)) continue;
    const chunk = manifest[key];
    if (chunk === undefined) {
      return yield* new MissingManifestEntryError({ entryKey: key });
    }
    eager.add(key);
    pending.push(...(chunk.imports ?? []));
  }
  return [...eager].map((key) => manifest[key]!.file).toSorted();
});

export const verifyEagerChunks = Effect.fn("verifyEagerChunks")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = yield* path.fromFileUrl(
    new URL("../dist/.vite/manifest.json", import.meta.url),
  );
  const raw = yield* fs
    .readFileString(manifestPath)
    .pipe(Effect.mapError((cause) => new ManifestReadError({ manifestPath, cause })));
  const manifest = yield* decodeManifest(raw);
  const files = yield* eagerChunkFiles(manifest);
  yield* Console.log(`The app loads ${files.length} chunks at startup (budget ${maxEagerChunks}).`);
  if (files.length > maxEagerChunks) {
    return yield* new EagerChunkBudgetError({ files, budget: maxEagerChunks });
  }
});

const command = Command.make("verify-eager-chunks", {}, () => verifyEagerChunks());

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

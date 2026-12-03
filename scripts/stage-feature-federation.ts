#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";

export const stageFeatureFederation = Effect.fn("stageFeatureFederation")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const parent = path.join(root, "apps/web/public/federation");
  yield* fs.makeDirectory(parent, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: parent,
    prefix: ".feature-stage-",
  });
  for (const [packageName, artifact, name] of [
    ["plugin-thread-context", "web", "thread-context"],
    ["plugin-thread-context", "transaction-web", "transaction-fixture"],
    ["plugin-thread-context", "scoring-web", "result-scoring-fixture"],
    ["plugin-thread-context", "thread-policy-web", "thread-policy-fixture"],
    ["plugin-thread-context", "web-service-provider", "web-service-provider-fixture"],
    ["plugin-thread-context", "web-service-consumer", "web-service-consumer-fixture"],
    ["plugin-index-progress", "web", "index-progress"],
  ] as const) {
    const source = path.join(root, "packages", packageName, "dist/federation", artifact);
    yield* fs.stat(path.join(source, "mf-manifest.json"));
    const staged = path.join(temporary, name);
    yield* fs.copy(source, staged);
    const destination = path.join(parent, name);
    yield* fs.remove(destination, { recursive: true, force: true });
    yield* fs.rename(staged, destination);
  }
  yield* Console.log("Staged the feature artifacts under the application's asset origin.");
}, Effect.scoped);

const command = Command.make("stage-feature-federation", {}, stageFeatureFederation).pipe(
  Command.withDescription("Stage the independently built feature UI artifacts."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

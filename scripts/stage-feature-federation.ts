#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

const stageFeatureArtifacts = Effect.fn("stageFeatureFederation")(function* (index: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const parent = path.join(root, "apps/web/public/federation");
  yield* fs.makeDirectory(parent, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: parent,
    prefix: ".feature-stage-",
  });
  const targets: Array<[string, string]> = [["thread-context", "federation"]];
  if (index) targets.push(["index-progress", "index"]);
  for (const [name, build] of targets) {
    const source = path.join(root, "examples/plugin-thread-context/dist", build, "web");
    yield* fs.stat(path.join(source, "mf-manifest.json"));
    const staged = path.join(temporary, name);
    yield* fs.copy(source, staged);
    const destination = path.join(parent, name);
    yield* fs.remove(destination, { recursive: true, force: true });
    yield* fs.rename(staged, destination);
    yield* Console.log(`Staged ${name} under the application's asset origin.`);
  }
});

export const stageFeatureFederation = (index = false) =>
  Effect.scoped(stageFeatureArtifacts(index));

const command = Command.make(
  "stage-feature-federation",
  { index: Flag.Boolean("index").pipe(Flag.withDefault(false)) },
  ({ index }) => stageFeatureFederation(index),
).pipe(Command.withDescription("Stage the Thread Context UI and optionally Index Progress."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

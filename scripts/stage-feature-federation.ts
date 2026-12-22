#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

export const stageFeatureFederation = Effect.fn("stageFeatureFederation")(function* ({
  threadPolicy = false,
}: { readonly threadPolicy?: boolean } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const name = threadPolicy ? "thread-policy-web" : "thread-context";
  const source = path.join(
    root,
    "examples/plugin-thread-context/dist",
    threadPolicy ? "thread-policy" : "federation",
    "web",
  );
  yield* fs.stat(path.join(source, "mf-manifest.json"));
  const parent = path.join(root, "apps/web/public/federation");
  yield* fs.makeDirectory(parent, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: parent,
    prefix: ".feature-stage-",
  });
  const staged = path.join(temporary, name);
  yield* fs.copy(source, staged);
  const destination = path.join(parent, name);
  yield* fs.remove(destination, { recursive: true, force: true });
  yield* fs.rename(staged, destination);
  yield* Console.log(`Staged the ${name} feature artifact under the application's asset origin.`);
}, Effect.scoped);

const command = Command.make(
  "stage-feature-federation",
  { threadPolicy: Flag.Boolean("thread-policy").pipe(Flag.withDefault(false)) },
  stageFeatureFederation,
).pipe(Command.withDescription("Stage the independently built feature UI artifact."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

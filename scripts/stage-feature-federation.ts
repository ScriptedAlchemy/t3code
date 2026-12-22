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
  index = false,
}: { readonly threadPolicy?: boolean; readonly index?: boolean } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const dist = path.join(root, "examples/plugin-thread-context/dist");
  const parent = path.join(root, "apps/web/public/federation");
  yield* fs.makeDirectory(parent, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: parent,
    prefix: ".feature-stage-",
  });
  const artifacts: ReadonlyArray<readonly [directory: string, name: string]> = threadPolicy
    ? [["thread-policy/web", "thread-policy-web"]]
    : [
        ["federation/web", "thread-context"],
        ["transaction/web", "transaction-fixture"],
        ["scoring/web", "result-scoring-fixture"],
        ...(index ? [["index/web", "index-progress"] as const] : []),
      ];
  for (const [directory, name] of artifacts) {
    const source = path.join(dist, directory);
    yield* fs.stat(path.join(source, "mf-manifest.json"));
    yield* fs.copy(source, path.join(temporary, name));
  }
  for (const [, name] of artifacts) {
    const destination = path.join(parent, name);
    yield* fs.remove(destination, { recursive: true, force: true });
    yield* fs.rename(path.join(temporary, name), destination);
  }
  yield* Console.log(`Staged ${artifacts.map(([, name]) => name).join(", ")}.`);
}, Effect.scoped);

const command = Command.make(
  "stage-feature-federation",
  {
    threadPolicy: Flag.Boolean("thread-policy").pipe(Flag.withDefault(false)),
    index: Flag.Boolean("index").pipe(Flag.withDefault(false)),
  },
  stageFeatureFederation,
).pipe(Command.withDescription("Stage the independently built feature UI artifacts."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

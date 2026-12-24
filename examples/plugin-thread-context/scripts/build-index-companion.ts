#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { companionResources, writeCompanion } from "../../../scripts/lib/pluginCompanion.ts";
import { indexHelper, indexIdentity, indexRelease } from "../src/indexMetadata.ts";

const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const files = path.join(root, "dist/index");
  const dist = path.join(root, "dist/index-companion");
  const directory = path.join(files, companionResources(indexIdentity));
  yield* fs.remove(path.join(files, "resources"), { recursive: true, force: true });
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.copyFile(
    path.join(root, "resources", indexHelper.path),
    path.join(directory, indexHelper.path),
  );
  yield* fs.remove(dist, { recursive: true, force: true });
  const pin = yield* writeCompanion({
    release: indexRelease("node/mf-manifest.json"),
    files,
    dist,
  });
  yield* Console.log(`Index companion at ${dist}. SHA-256 ${pin}`);
});
if (import.meta.main) build.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);

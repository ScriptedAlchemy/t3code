#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { fixtureSecretRelease } from "../src/release.ts";

const writeVaultDescriptor = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const descriptor = yield* path.fromFileUrl(
    new URL("../dist/federation/vault.json", import.meta.url),
  );
  yield* fs.writeFileString(
    descriptor,
    canonicalizeJson(fixtureSecretRelease("./node/mf-manifest.json")),
  );
});

if (import.meta.main) {
  writeVaultDescriptor.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}

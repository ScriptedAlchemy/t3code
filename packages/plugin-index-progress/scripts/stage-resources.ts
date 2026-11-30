#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Command from "effect/cli/Command";
import { indexHelper, indexIdentity } from "../src/metadata.ts";

class ResourceDigestMismatch extends Schema.TaggedError<
  ResourceDigestMismatch,
  { readonly brand: unique symbol }
>()("ResourceDigestMismatch", {}) {}

export const stageIndexResources = Effect.fn("IndexProgress.stageResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const source = yield* path.fromFileUrl(new URL("../resources/index.mjs", import.meta.url));
  const bytes = yield* fs.readFile(source);
  const checksum = yield* digest.digest(Digest.sha256, bytes);
  if (Hex.encode(checksum) !== indexHelper.sha256) return yield* new ResourceDigestMismatch({});
  const root = yield* path.fromFileUrl(new URL("../dist/resources/", import.meta.url));
  const directory = path.join(
    root,
    featureResourceDirectory(indexIdentity.pluginId, indexIdentity.releaseId),
  );
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFile(path.join(directory, indexHelper.path), bytes, { mode: 0o600 });
});

const command = Command.make("stage-index-resources", {}, stageIndexResources);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}

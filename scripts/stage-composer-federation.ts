#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { readFeatureDistribution } from "@t3tools/plugin-api/installation";
import { localDistribution } from "../apps/server/src/plugins/pluginDistribution.ts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";

const fixtures = [
  {
    name: "composer-layout",
    releaseId: "composer-layout-v3",
    pin: "ed42f7ef82ed2c0239b7b98d7b50d74a115bf2f9f880c16d0bc8b277fb9df385",
  },
  {
    name: "draft-action",
    releaseId: "draft-action-v2",
    pin: "f08bb943169d41505cedd843dc1d34c6f9fecf8616675e2dbbe579ddfa3d40ca",
  },
  {
    name: "follow",
    releaseId: "follow-v2",
    pin: "66a239ec8b01833a22cdee5d399b02b2ede54d399903a450968533b89259392b",
  },
];

export const stageComposerFederation = Effect.fn("stageComposerFederation")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const destinationRoot = path.join(root, "apps/web/public/federation");
  yield* fs.makeDirectory(destinationRoot, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: destinationRoot,
    prefix: ".composer-stage-",
  });
  for (const { name, releaseId, pin } of fixtures) {
    const directory = yield* localDistribution(
      `https://scriptedalchemy.github.io/t3-plugins/${name}/${releaseId}/${pin.slice(0, 12)}/package/`,
      pin,
    );
    const { inventorySha256 } = yield* readFeatureDistribution(directory, pin);
    yield* fs.copy(
      path.join(directory, "installed", inventorySha256, "files/web"),
      path.join(temporary, name + ".web"),
    );
  }
  for (const { name } of fixtures) {
    const destination = path.join(destinationRoot, name);
    yield* fs.remove(destination, { recursive: true, force: true });
    yield* fs.rename(path.join(temporary, name + ".web"), destination);
  }
  yield* Console.log("Staged composer UI artifacts under the application's asset origin.");
}, Effect.scoped);

const command = Command.make("stage-composer-federation", {}, stageComposerFederation).pipe(
  Command.withDescription("Stage the independently built composer UI integration fixtures."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layerDigest]),
    NodeRuntime.runMain,
  );
}

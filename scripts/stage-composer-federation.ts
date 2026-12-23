#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ProviderInstallationError,
  readFeatureDistribution,
} from "@t3tools/plugin-api/installation";
import * as Digest from "effect/crypto/Digest";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { readRemotePluginFile } from "../apps/server/src/plugins/remoteFeatureCompanion.ts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";

// Registry pins cover lock.json. Verify the archive separately before extracting it.
const fixtures = [
  {
    name: "composer-layout",
    releaseId: "composer-layout-v2",
    pin: "dae62a717c00bac1676b880b1a4692918ac15fe59fd61fc67093f5bb874e0708",
    archiveSha256: "1f2292aaac623a4257812a1a0a57de789ac5f2823b0ae1ad0a16dfda80ea8aa7",
  },
  {
    name: "draft-action",
    releaseId: "draft-action-v1",
    pin: "1cb4c8da7cc769b3253d329f172b90386aca05c2a59fa900a0bf98e00b5b2575",
    archiveSha256: "dc510e05b5f3197cdac1e2c7606c1b2de32ced4e58a10d639c159bd951e3d4c8",
  },
  {
    name: "follow",
    releaseId: "follow-v1",
    pin: "f5c93ad5d1adb47a37dbbecf040ca489bed92553786889c3faa921ce9f079831",
    archiveSha256: "610d603410193add45475745c4ddbbd3b515f34b96e8042f3c9c1e8e13466f89",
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
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  for (const { name, releaseId, pin, archiveSha256 } of fixtures) {
    const url = new URL(
      `https://scriptedalchemy.github.io/t3-plugins/${name}/${releaseId}/${pin.slice(0, 12)}/${name}.tar.gz`,
    );
    const bytes = yield* readRemotePluginFile(url, 8 * 1024 * 1024);
    if ((yield* digest.digestHex(Digest.sha256, bytes)) !== archiveSha256) {
      return yield* new ProviderInstallationError({
        problem: `Unexpected archive digest for ${name}.`,
      });
    }
    const archive = path.join(temporary, name + ".tar.gz");
    yield* fs.writeFile(archive, bytes);
    const status = yield* spawner.exitCode(
      ChildProcess.make("tar", ["-xzf", archive, "-C", temporary]),
    );
    if (status !== 0)
      return yield* new ProviderInstallationError({ problem: `Cannot unpack ${name}.` });
    const directory = path.join(temporary, name);
    const { inventorySha256 } = yield* readFeatureDistribution(directory, pin);
    yield* fs.rename(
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

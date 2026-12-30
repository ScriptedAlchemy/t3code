#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { createRslib, loadConfig } from "@rslib/core";
import { readFeatureDistribution } from "@t3tools/plugin-api/installation";
import { localDistribution } from "../apps/server/src/plugins/pluginDistribution.ts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

const demos = ["composer-layout", "draft-action"];
const follow = {
  releaseId: "follow-v2",
  pin: "66a239ec8b01833a22cdee5d399b02b2ede54d399903a450968533b89259392b",
};

class DemoBuildError extends Schema.TaggedError<DemoBuildError>()("DemoBuildError", {
  cause: Schema.Defect(),
}) {}

const buildDemos = (cwd: string) =>
  Effect.tryPromise({
    try: async () => {
      const { content } = await loadConfig({ cwd });
      const rslib = await createRslib({ cwd, config: content });
      await rslib.build();
    },
    catch: (cause) => new DemoBuildError({ cause }),
  });

const stageComposerFederation = Effect.fn("stageComposerFederation")(function* (options: {
  readonly demosOnly: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../", import.meta.url));
  const destinationRoot = path.join(root, "apps/web/public/federation");
  yield* fs.makeDirectory(destinationRoot, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({
    directory: destinationRoot,
    prefix: ".composer-stage-",
  });
  yield* buildDemos(path.join(root, "plugins"));
  for (const name of demos) {
    yield* fs.copy(path.join(root, "plugins/dist", name), path.join(temporary, name));
  }
  if (!options.demosOnly) {
    const { releaseId, pin } = follow;
    const directory = yield* localDistribution(
      `https://scriptedalchemy.github.io/t3-plugins/follow/${releaseId}/${pin.slice(0, 12)}/package/`,
      pin,
    );
    const { inventorySha256 } = yield* readFeatureDistribution(directory, pin);
    yield* fs.copy(
      path.join(directory, "installed", inventorySha256, "files/web"),
      path.join(temporary, "follow"),
    );
  }
  for (const name of options.demosOnly ? demos : [...demos, "follow"]) {
    const destination = path.join(destinationRoot, name);
    yield* fs.remove(destination, { recursive: true, force: true });
    yield* fs.rename(path.join(temporary, name), destination);
  }
  yield* Console.log("Staged composer UI artifacts under the application's asset origin.");
}, Effect.scoped);

const command = Command.make(
  "stage-composer-federation",
  {
    demosOnly: Flag.Boolean("demos-only").pipe(
      Flag.withDescription("Stage only the demos built from plugins/, without network access."),
      Flag.withDefault(false),
    ),
  },
  stageComposerFederation,
).pipe(Command.withDescription("Stage the composer UI plugins for the web app."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layerDigest]),
    NodeRuntime.runMain,
  );
}

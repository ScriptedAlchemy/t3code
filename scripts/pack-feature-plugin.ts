#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import { packFeaturePlugin } from "../apps/server/src/plugins/packPlugin.ts";

export { packFeaturePlugin };

const command = Command.make(
  "pack-feature-plugin",
  {
    selection: Argument.String("selection.json").pipe(
      Argument.withDescription("Feature plugin selection with one enabled release."),
    ),
    filesDirectory: Argument.String("files-directory").pipe(
      Argument.withDescription(
        "Federation build directory containing web/ and, for paired releases, node/.",
      ),
    ),
    outputDirectory: Argument.String("new-output-directory").pipe(
      Argument.withDescription("New distribution directory in an existing parent directory."),
    ),
  },
  ({ selection, filesDirectory, outputDirectory }) =>
    packFeaturePlugin(selection, filesDirectory, outputDirectory).pipe(Effect.flatMap(Console.log)),
).pipe(Command.withDescription("Package a built federation feature for T3."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}

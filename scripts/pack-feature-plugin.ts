#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  decodeInstalledFeatureSelection,
  isBundledFeatureRelease,
  PackableFeatureSelection,
} from "@t3tools/plugin-api/feature-release";
import { readPluginFile, MAX_METADATA_BYTES } from "@t3tools/plugin-api/installation";
import effectPackageJson from "effect/package.json" with { type: "json" };
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

import { packPlugin, PackPluginError } from "./lib/pack-plugin.ts";

const decodeSourceSelection = Schema.decodeUnknownSync(
  Schema.fromJsonString(PackableFeatureSelection),
  {
    onExcessProperty: "error",
  },
);

export const packFeaturePlugin = Effect.fn("PackFeaturePlugin.pack")(function* (
  selectionPath: string,
  filesDirectory: string,
  outputDirectory: string,
) {
  const input = yield* readPluginFile(selectionPath, MAX_METADATA_BYTES);
  const selection = yield* Effect.try({
    try: () => {
      const selection = decodeSourceSelection(
        new TextDecoder("utf-8", { fatal: true }).decode(input),
      );
      return decodeInstalledFeatureSelection({
        ...selection,
        plugins: selection.plugins.map(({ enabled, release }) => ({
          enabled,
          release:
            "effectVersion" in release
              ? release
              : { ...release, effectVersion: effectPackageJson.version },
        })),
      });
    },
    catch: (cause) => new PackPluginError({ message: "Invalid feature plugin selection.", cause }),
  });
  const [selected] = selection.plugins;
  if (selection.plugins.length !== 1 || !selected?.enabled) {
    return yield* new PackPluginError({
      message: "Select exactly one enabled feature release.",
    });
  }

  const descriptor = selected.release;
  if ("operations" in descriptor && !isBundledFeatureRelease(descriptor)) {
    return yield* new PackPluginError({
      message: "This packer requires a web-only release or a bundled Node and web release.",
    });
  }
  const { lockSha256 } = yield* packPlugin(descriptor, filesDirectory, outputDirectory);
  return lockSha256;
});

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

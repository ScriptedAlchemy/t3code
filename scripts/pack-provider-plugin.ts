#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MAX_METADATA_BYTES, readPluginFile } from "@t3tools/plugin-api/installation";
import { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

import { packPlugin, PackPluginError } from "./lib/pack-plugin.ts";

const decodeRelease = Schema.decodeUnknownSync(Schema.fromJsonString(ProviderPluginRelease), {
  onExcessProperty: "error",
});

export const packProviderPlugin = Effect.fn("PackProviderPlugin.pack")(function* (
  filesDirectory: string,
  outputDirectory: string,
) {
  const path = yield* Path.Path;
  const bytes = yield* readPluginFile(
    path.join(filesDirectory, "provider.json"),
    MAX_METADATA_BYTES,
  );
  const release = yield* Effect.try({
    try: () => decodeRelease(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    catch: (cause) => new PackPluginError({ message: "Invalid provider.json.", cause }),
  });
  return yield* packPlugin(release, filesDirectory, outputDirectory);
});

const command = Command.make(
  "pack-provider-plugin",
  {
    files: Argument.String("files-directory").pipe(
      Argument.withDescription("Federation build containing provider.json, node/ and web/."),
    ),
    output: Argument.String("new-output-directory"),
  },
  ({ files, output }) =>
    packProviderPlugin(files, output).pipe(
      Effect.flatMap(({ lockSha256 }) => Console.log(lockSha256)),
    ),
).pipe(Command.withDescription("Package a built provider for offline installation."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}

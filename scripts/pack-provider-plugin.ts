#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import { packProviderPlugin } from "../apps/server/src/plugins/packPlugin.ts";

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

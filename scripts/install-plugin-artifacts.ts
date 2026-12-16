#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PluginArtifactInventory } from "@t3tools/plugin-api/artifacts";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Schema from "effect/Schema";

import {
  installPluginDistribution,
  PluginDistributionError,
} from "../apps/server/src/plugins/distribution.ts";
import { preparePluginArtifacts } from "./lib/plugin-artifact-staging.ts";

const Release = Schema.Struct({
  pluginId: PluginArtifactInventory.fields.pluginId,
  releaseId: PluginArtifactInventory.fields.releaseId,
  artifacts: Schema.Struct({
    node: Schema.optionalKey(Schema.Struct({ entry: Schema.String })),
    web: Schema.optionalKey(Schema.Struct({ entry: Schema.String })),
  }),
});
const isRelease = Schema.is(Release);
const json = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const decodeJson = Schema.decodeEffect(json);
const encodeJson = Schema.encodeEffect(json);
const decodePlatforms = Schema.decodeUnknownEffect(PluginArtifactInventory.fields.platforms);
const decodeArchitectures = Schema.decodeUnknownEffect(
  PluginArtifactInventory.fields.architectures,
);

const optional = (name: string) => Flag.String(name).pipe(Flag.withDefault(undefined));

const command = Command.make(
  "install-plugin-artifacts",
  {
    manifest: optional("manifest"),
    sha256: optional("sha256"),
    output: optional("output"),
    release: optional("release"),
    files: optional("files"),
    store: optional("store"),
    platform: Flag.String("platform").pipe(Flag.atLeast(0)),
    arch: Flag.String("arch").pipe(Flag.atLeast(0)),
    node: optional("node"),
    web: optional("web"),
    resources: optional("resources"),
  },
  Effect.fn("install-plugin-artifacts")(function* ({
    manifest,
    sha256,
    output,
    release: descriptor,
    files,
    store,
    platform,
    arch,
    node,
    web,
    resources,
  }) {
    if (manifest !== undefined || sha256 !== undefined || output !== undefined) {
      if (
        !manifest ||
        !sha256 ||
        !output ||
        platform.length ||
        arch.length ||
        [descriptor, files, store, node, web, resources].some((value) => value !== undefined)
      )
        return yield* new PluginDistributionError({
          reason: "invalid",
          message: "Use --manifest, --sha256 and --output together without local flags.",
        });
      const prepared = yield* installPluginDistribution({ manifest, sha256, output });
      return yield* Console.log(yield* encodeJson(prepared));
    }
    if (!descriptor || !files || !store)
      return yield* new PluginDistributionError({
        reason: "invalid",
        message:
          "Expected --release, --files and --store, with --platform and --arch target declarations.",
      });
    const fs = yield* FileSystem.FileSystem;
    const release = yield* decodeJson(yield* fs.readFileString(descriptor));
    if (!isRelease(release))
      return yield* new PluginDistributionError({
        reason: "invalid",
        message: "Expected a plugin release descriptor.",
      });
    const platforms = yield* decodePlatforms(platform);
    const architectures = yield* decodeArchitectures(arch);
    const prepared = yield* Effect.tryPromise({
      try: () =>
        preparePluginArtifacts({
          release,
          files,
          store,
          platforms,
          architectures,
          targets: {
            ...(node ? { node } : {}),
            ...(web ? { web } : {}),
            ...(resources ? { resources } : {}),
          },
        }),
      catch: (cause) =>
        new PluginDistributionError({
          reason: "invalid",
          message: "Local artifact preparation failed.",
          cause,
        }),
    });
    yield* Console.log(yield* encodeJson(prepared));
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}

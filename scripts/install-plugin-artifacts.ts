#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Standalone maintainer command prepares immutable local artifact sets.

import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";

import * as Schema from "effect/Schema";
import { PluginArtifactInventory } from "@t3tools/plugin-api/artifacts";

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
const decodePlatforms = Schema.decodeUnknownSync(PluginArtifactInventory.fields.platforms);
const decodeArchitectures = Schema.decodeUnknownSync(PluginArtifactInventory.fields.architectures);

const { values } = NodeUtil.parseArgs({
  options: {
    release: { type: "string" },
    files: { type: "string" },
    store: { type: "string" },
    platform: { type: "string", multiple: true },
    arch: { type: "string", multiple: true },
    node: { type: "string" },
    web: { type: "string" },
    resources: { type: "string" },
  },
});
if (!values.release || !values.files || !values.store)
  throw new Error(
    "Expected --release, --files and --store, with --platform and --arch target declarations.",
  );
const release: unknown = JSON.parse(await NodeFSP.readFile(values.release, "utf8"));
if (!isRelease(release)) throw new Error("Expected a plugin release descriptor.");
const prepared = await preparePluginArtifacts({
  release,
  files: values.files,
  store: values.store,
  platforms: decodePlatforms(values.platform),
  architectures: decodeArchitectures(values.arch),
  targets: {
    ...(values.node ? { node: values.node } : {}),
    ...(values.web ? { web: values.web } : {}),
    ...(values.resources ? { resources: values.resources } : {}),
  },
});
process.stdout.write(`${JSON.stringify(prepared, null, 2)}\n`);

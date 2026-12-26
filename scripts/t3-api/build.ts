#!/usr/bin/env node
/**
 * Builds the plugin API as the `t3_api` Module Federation remote. The running app and each release
 * serve these files, so plugins can build and test without a T3 Code checkout.
 */
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createRslib } from "@rslib/core";
import { appModules, appRemoteName } from "@t3tools/plugin-api/federation";
import {
  featureClientShareKeys,
  featureEffectModules,
  featureHostCompatibility,
  featureNodeShareKeys,
  featureShareConfig,
} from "@t3tools/plugin-api/feature-sharing";
import { secretProviderNodeShareKeys } from "@t3tools/plugin-api/secret-provider-sharing";
import { providerClientShareKeys, providerNodeShareKeys } from "@t3tools/plugin-api/sharing";
import { uiClientShareKeys } from "@t3tools/plugin-api/ui-sharing";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as EffectModules from "effect";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Digest from "effect/crypto/Digest";
import JSZip from "jszip";

import serverPackageJson from "../../apps/server/package.json" with { type: "json" };
import { generate } from "../feature-types/index.ts";
import { T3_API_CLIENT_PATH } from "./options.ts";
import type { HostShare, HostShares, release as publishedRelease } from "./types/build.ts";

const targets = ["web", "node"] as const;
type Target = (typeof targets)[number];

class T3ApiBuildError extends Schema.TaggedError<T3ApiBuildError>()("T3ApiBuildError", {
  message: Schema.String,
}) {}

const JsonRecord = Schema.Record(Schema.String, Schema.Unknown);
const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(Schema.Struct({ metaData: JsonRecord }), [JsonRecord]),
  ),
);
const decodeWorkspace = Schema.decodeEffect(
  fromYaml(Schema.Struct({ patchedDependencies: Schema.Record(Schema.String, Schema.String) })),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const modulesFor = (target: Target) =>
  Object.entries(appModules).flatMap(([name, entry]) =>
    target in entry ? [{ name, module: entry.module }] : [],
  );

/** Effect and React as each host shares them. A plugin gets T3 modules from the remote instead. */
const libraries = (keys: ReadonlyArray<string>): ReadonlyArray<HostShare> =>
  [
    ...new Set(
      // The hosts expand `effect/` into the modules that Effect's root exports.
      keys.flatMap((key) =>
        key === "effect/" ? Object.keys(featureEffectModules(EffectModules)) : [key],
      ),
    ),
  ]
    .filter((key) => !key.startsWith("@t3tools/") && !key.startsWith("effect-acp/"))
    .sort()
    .map((name) => ({ name, requiredVersion: featureShareConfig(name).requiredVersion }));

const hostShares: HostShares = {
  web: libraries([...featureClientShareKeys, ...uiClientShareKeys, ...providerClientShareKeys]),
  node: {
    feature: libraries(featureNodeShareKeys),
    provider: libraries(providerNodeShareKeys),
    "secret-provider": libraries(secretProviderNodeShareKeys),
  },
};
const librariesFor = (target: Target) =>
  target === "web" ? hostShares.web : Object.values(hostShares.node).flat();

// Tests run on the Node platform, which uses Effect modules the host does not share. Without these,
// a test bundles its own copies, and they load a second Effect.
const testEffectModules = Effect.fn("T3Api.testEffectModules")(function* (effectRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readDirectory(effectRoot, { recursive: true })).flatMap((file) => {
    const name = /^((?:cluster|crypto|http|net|process|rpc|socket|testing)\/[^/]+)\.js$/.exec(
      file.replaceAll("\\", "/"),
    )?.[1];
    return name ? [`effect/${name.replace(/\/index$/, "")}`] : [];
  });
});

const buildRemote = Effect.fn("T3Api.buildRemote")(function* (input: {
  readonly target: Target;
  readonly repoRoot: string;
  readonly output: string;
  readonly buildModule: string;
}) {
  const { target, repoRoot, output } = input;
  const node = target === "node";
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Shares resolve from the app that hosts them, so the entries need that app's dependencies.
  const cwd = path.join(repoRoot, node ? "apps/server" : "apps/web");
  const entries = yield* fs.makeTempDirectoryScoped({
    directory: path.join(cwd, "node_modules"),
    prefix: ".t3-api-",
  });
  const testShares = node
    ? yield* testEffectModules(path.join(cwd, "node_modules/effect/dist"))
    : [];
  const shares = [
    ...new Set([
      ...modulesFor(target).map(({ module }) => module),
      ...librariesFor(target).map(({ name }) => name),
      ...testShares,
    ]),
  ].sort();
  const exposes: Record<string, string> = {};
  const writeEntry = Effect.fnUntraced(function* (name: string, source: string) {
    exposes[`./${name}`] = path.join(entries, `${name}.mjs`);
    yield* fs.writeFileString(path.join(entries, `${name}.mjs`), source);
  });
  for (const { name, module } of modulesFor(target)) {
    yield* writeEntry(name, `export * from "${module}";\n`);
  }
  // Rspack provides a shared module only when the build imports it.
  yield* writeEntry(
    "shares",
    `export default [\n${shares.map((key) => `  () => import("${key}"),\n`).join("")}];\n`,
  );
  if (node) {
    yield* writeEntry("build", input.buildModule);
    const testing = path.join(import.meta.dirname, "testing.ts");
    yield* writeEntry("testing", `export * from ${yield* encodeJson(testing)};\n`);
  }

  yield* Effect.tryPromise({
    try: async () => {
      const rslib = await createRslib({
        cwd,
        config: {
          source: { entry: {} },
          lib: [
            {
              format: "mf",
              dts: false,
              output: {
                target,
                assetPrefix: "auto",
                minify: true,
                autoExternal: false,
                distPath: { root: output },
                cleanDistPath: true,
              },
              ...(node ? { tools: { rspack: { externalsType: "commonjs" } } } : {}),
            },
          ],
          plugins: [
            pluginModuleFederation(
              {
                name: appRemoteName,
                filename: "remoteEntry.js",
                dts: false,
                exposes,
                shared: Object.fromEntries(
                  shares.map((key) => {
                    const config = featureShareConfig(key);
                    return [key, { ...config, version: config.requiredVersion || "0.0.0" }];
                  }),
                ),
              },
              node ? { target: "node" } : {},
            ),
          ],
        },
      });
      await rslib.build();
    },
    catch: (error) => new T3ApiBuildError({ message: `The ${target} build failed: ${error}` }),
  });
});

const finishRemote = Effect.fn("T3Api.finishRemote")(function* (output: string, types: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.remove(path.join(output, "mf-stats.json"));
  // electron-builder drops every *.d.ts file from the desktop app, so the API types need another name.
  const names = { zip: "@mf-types.zip", api: "@mf-types.api.ts" };
  yield* fs.copyFile(path.join(types, "@mf-types.zip"), path.join(output, names.zip));
  yield* fs.copyFile(path.join(types, "@mf-types.d.ts"), path.join(output, names.api));
  const file = path.join(output, "mf-manifest.json");
  const manifest = yield* decodeManifest(yield* fs.readFileString(file));
  yield* fs.writeFileString(
    file,
    yield* encodeJson({
      ...manifest,
      metaData: {
        ...manifest.metaData,
        // The Node build leaves this empty, and then type downloads fail without an error.
        publicPath: "auto",
        types: { path: "", name: "", ...names },
      },
    }),
  );
});

const describeRelease = Effect.fn("T3Api.describeRelease")(function* (input: {
  readonly version: string;
  readonly repoRoot: string;
  readonly types: Record<Target, string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);

  const { patchedDependencies } = yield* decodeWorkspace(
    yield* fs.readFileString(path.join(input.repoRoot, "pnpm-workspace.yaml")),
  );
  const patch = patchedDependencies[`effect@${featureHostCompatibility.effectVersion}`];
  const compatibility = {
    ...featureHostCompatibility,
    effectPatchSha256: patch
      ? yield* sha256(yield* fs.readFile(path.join(input.repoRoot, patch)))
      : null,
  };

  // Changes with the API's types, shares and versions. The T3 version stays out: releases with the
  // same API have the same digest.
  const api: unknown[] = [compatibility];
  for (const target of targets) {
    api.push(target, modulesFor(target), hostShares[target]);
    const archive = yield* fs.readFile(path.join(input.types[target], "@mf-types.zip"));
    const read = <A>(load: () => Promise<A>) =>
      Effect.tryPromise({
        try: load,
        catch: (error) =>
          new T3ApiBuildError({ message: `Cannot read the ${target} types: ${error}` }),
      });
    const zip = yield* read(() => JSZip.loadAsync(archive));
    for (const name of Object.keys(zip.files).sort()) {
      const file = zip.files[name];
      if (file && !file.dir) {
        api.push([name, yield* sha256(yield* read(() => file.async("uint8array")))]);
      }
    }
  }
  return {
    version: input.version,
    ...compatibility,
    apiDigest: yield* sha256(new TextEncoder().encode(yield* encodeJson(api))),
  };
}, Effect.provide(Digest.layerWebCrypto));

const buildT3Api = Effect.fn("buildT3Api")(function* (input: {
  readonly version: string;
  readonly output: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* path.fromFileUrl(new URL("../..", import.meta.url));
  const output = path.resolve(input.output);
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-api-" });
  const types = { web: path.join(temp, "types-web"), node: path.join(temp, "types-node") };
  yield* Effect.forEach(targets, (target) => generate(target, types[target]), {
    concurrency: "unbounded",
    discard: true,
  });
  const release: typeof publishedRelease = yield* describeRelease({
    version: input.version,
    repoRoot,
    types,
  });
  const buildModule = [
    `import { makeFederation } from ${yield* encodeJson(path.join(import.meta.dirname, "options.ts"))};`,
    `export const release = ${yield* encodeJson(release)};`,
    `export const federation = makeFederation(${yield* encodeJson(hostShares)});`,
  ].join("\n");
  yield* fs.remove(output, { recursive: true, force: true });
  yield* Effect.forEach(
    targets,
    (target) =>
      buildRemote({ target, repoRoot, output: path.join(output, target), buildModule }).pipe(
        Effect.andThen(finishRemote(path.join(output, target), types[target])),
      ),
    { concurrency: "unbounded", discard: true },
  );
  yield* fs.writeFileString(path.join(output, "release.json"), `${yield* encodeJson(release)}\n`);
  yield* Console.log(`[t3-api] Built ${release.version} (API ${release.apiDigest.slice(0, 12)}).`);
}, Effect.scoped);

const command = Command.make(
  "t3-api",
  {
    output: Flag.String("output").pipe(
      Flag.withDescription("Directory to replace. A dev server serves the default."),
      Flag.withDefault(
        `${import.meta.dirname}/../../apps/server/dist/client/${T3_API_CLIENT_PATH}`,
      ),
    ),
  },
  ({ output }) => buildT3Api({ version: serverPackageJson.version, output }),
);
Command.run(command, { version: "1.0.0" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);

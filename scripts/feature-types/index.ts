#!/usr/bin/env node

import * as NodeModule from "node:module";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { appRemoteName, appShareKey } from "@t3tools/plugin-api/federation";
import { featureClientShareKeys, featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";
import { providerClientShareKeys } from "@t3tools/plugin-api/sharing";
import { uiClientShareKeys } from "@t3tools/plugin-api/ui-sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";
import * as Base64 from "effect/encoding/Base64";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import ts from "typescript-legacy";

type Target = "web" | "node";

class FeatureTypesError extends Schema.TaggedError<FeatureTypesError>()("FeatureTypesError", {
  message: Schema.String,
}) {}

function exposesFor(target: Target) {
  const shares =
    target === "web"
      ? [...featureClientShareKeys, ...uiClientShareKeys, ...providerClientShareKeys]
      : featureNodeShareKeys;
  return [...new Set(shares)].flatMap((key) => {
    if (!key.startsWith("@t3tools/")) return [];
    const name = key.slice(key.lastIndexOf("/") + 1);
    return appShareKey(name) === key ? [name] : [];
  });
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function mfCli() {
  const example = NodeModule.createRequire(
    import.meta.resolve("@t3tools/plugin-thread-context/operation"),
  );
  const rsbuild = NodeModule.createRequire(example.resolve("@module-federation/rsbuild-plugin"));
  return NodeModule.createRequire(rsbuild.resolve("@module-federation/enhanced")).resolve(
    "@module-federation/cli/bin/mf.js",
  );
}

const runDts = Effect.fn("FeatureTypes.runDts")(function* (
  cwd: string,
  config: object,
  args: string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* fs.writeFileString(
    path.join(cwd, "module-federation.config.ts"),
    `export default ${yield* encodeJson(config)};`,
  );
  const exit = yield* spawner.exitCode(
    ChildProcess.make(yield* HostProcess.ExecutablePath, [mfCli(), "dts", ...args], {
      cwd,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (exit !== 0) return yield* new FeatureTypesError({ message: `mf dts exited with ${exit}.` });
});

const nonempty = Effect.fn("FeatureTypes.nonempty")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(file);
  if (!bytes.length)
    return yield* new FeatureTypesError({ message: `Empty type artifact at ${file}.` });
  return bytes;
});

// Some Effect schemas exceed TypeScript's declaration serialization limit (TS7056).
// Keep their inferred types by shipping the reachable public TS files behind types-only exports.
const stageContracts = Effect.fn("FeatureTypes.stageContracts")(function* (
  names: string[],
  modules: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packages = yield* path.fromFileUrl(new URL("../../packages", import.meta.url));
  const entries: Record<string, string> = {};
  for (const name of names) {
    entries[name] = yield* path.fromFileUrl(new URL(import.meta.resolve(appShareKey(name))));
  }
  const program = ts.createProgram(Object.values(entries), {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    noLib: true,
  });
  yield* fs.makeDirectory(modules, { recursive: true });
  yield* fs.copyFile(path.join(packages, "../LICENSE"), path.join(modules, "../LICENSE"));
  const included = new Set<string>();
  for (const file of program.getSourceFiles()) {
    const relative = path.relative(packages, file.fileName).split(path.sep).join("/");
    const pkg = relative.split("/")[0];
    if (!pkg || !["contracts", "plugin-api", "pr-review-plugin-api"].includes(pkg)) continue;
    const dest = path.join(modules, "@t3tools", relative);
    yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
    yield* fs.writeFileString(dest, file.text);
    included.add(pkg);
  }
  for (const pkg of included) {
    if (pkg === "pr-review-plugin-api")
      yield* fs.copyFile(
        path.join(packages, pkg, "LICENSE"),
        path.join(modules, "@t3tools", pkg, "LICENSE"),
      );
    const exports =
      pkg === "plugin-api"
        ? Object.fromEntries(
            Object.entries(entries)
              .filter(([name]) => name !== "contracts")
              .map(([name, entry]) => [
                "./" + name,
                {
                  types:
                    "./" + path.relative(path.join(packages, pkg), entry).split(path.sep).join("/"),
                },
              ]),
          )
        : { ".": { types: pkg === "contracts" ? "./src/index.ts" : "./index.d.ts" } };
    yield* fs.writeFileString(
      path.join(modules, "@t3tools", pkg, "package.json"),
      yield* encodeJson({ name: "@t3tools/" + pkg, type: "module", exports }),
    );
  }
});

const workspace = Effect.fn("FeatureTypes.workspace")(function* (output: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destination = path.resolve(output);
  if (yield* fs.exists(destination))
    return yield* new FeatureTypesError({ message: "Choose a new type output directory." });
  yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
  const cwd = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ directory: path.dirname(destination) }),
  );
  const compiler = yield* path.fromFileUrl(
    new URL(import.meta.resolve("typescript-legacy/package.json")),
  );
  yield* fs.makeDirectory(path.join(cwd, "node_modules"));
  yield* fs.symlink(path.dirname(compiler), path.join(cwd, "node_modules/typescript"));
  return { cwd, destination };
});

export const generate = Effect.fn("FeatureTypes.generate")(function* (
  target: Target,
  output: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { cwd, destination } = yield* workspace(output);
  const names = exposesFor(target);
  const exposes: Record<string, string> = {};
  const rootDir = path.join(cwd, "entries");
  yield* fs.makeDirectory(rootDir);
  for (const name of names) {
    const entry = path.join(rootDir, name + ".ts");
    yield* fs.writeFileString(entry, `export * from "${appShareKey(name)}";\n`);
    exposes["./" + name] = entry;
  }
  const dist = path.join(cwd, "dist");
  const modules = path.join(dist, "@mf-types/node_modules");
  yield* stageContracts(names, modules);
  yield* fs.symlink(path.join(modules, "@t3tools"), path.join(cwd, "node_modules/@t3tools"));
  const peers = yield* path.fromFileUrl(
    new URL("../../packages/plugin-api/node_modules", import.meta.url),
  );
  for (const peer of target === "web" ? ["effect", "react", "@types/react"] : ["effect"]) {
    const link = path.join(cwd, "node_modules", peer);
    yield* fs.makeDirectory(path.dirname(link), { recursive: true });
    yield* fs.symlink(yield* fs.realPath(path.join(peers, peer)), link);
  }
  yield* fs.writeFileString(
    path.join(cwd, "tsconfig.json"),
    yield* encodeJson({
      compilerOptions: {
        rootDir,
        module: "ESNext",
        moduleResolution: "Bundler",
        target: "ESNext",
        strict: true,
        exactOptionalPropertyTypes: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
        types: [],
      },
      files: Object.values(exposes),
    }),
  );
  yield* runDts(
    cwd,
    {
      name: appRemoteName,
      exposes,
      dts: {
        generateTypes: { abortOnError: true, generateAPITypes: true, deleteTypesFolder: true },
      },
    },
    ["--fetch", "false", "--output", "dist"],
  );
  for (const file of ["@mf-types.zip", "@mf-types.d.ts"]) yield* nonempty(path.join(dist, file));
  yield* fs.rename(dist, destination);
}, Effect.scoped);

export const consume = Effect.fn("FeatureTypes.consume")(function* (
  target: Target,
  archive: string,
  output: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { cwd, destination } = yield* workspace(output);
  const zip = Base64.encode(yield* nonempty(path.join(archive, "@mf-types.zip")));
  const api = Base64.encode(yield* nonempty(path.join(archive, "@mf-types.d.ts")));
  yield* fs.writeFileString(path.join(cwd, "tsconfig.json"), "{}");
  yield* runDts(
    cwd,
    {
      name: "feature_author",
      dts: {
        consumeTypes: {
          abortOnError: true,
          consumeAPITypes: true,
          remoteTypeUrls: {
            [appRemoteName]: {
              alias: appRemoteName,
              zip: "data:application/zip;base64," + zip,
              api: "data:text/plain;base64," + api,
            },
          },
        },
      },
    },
    ["--generate", "false"],
  );
  const types = path.join(cwd, "@mf-types");
  const remote = path.join(types, appRemoteName);
  yield* nonempty(path.join(types, "index.d.ts"));
  const apiText = new TextDecoder().decode(yield* nonempty(path.join(remote, "apis.d.ts")));
  const paths: Record<string, string[]> = {};
  for (const name of exposesFor(target)) {
    const key = appRemoteName + "/" + name;
    if (!apiText.includes(`'${key}'`))
      return yield* new FeatureTypesError({ message: `Missing API type for ${key}.` });
    yield* nonempty(path.join(remote, name + ".d.ts"));
    const declaration = path.join(remote, "compiled-types", name + ".d.ts");
    yield* nonempty(declaration);
    const pkg = ts.resolveModuleName(
      appShareKey(name),
      declaration,
      { moduleResolution: ts.ModuleResolutionKind.Bundler },
      ts.sys,
    ).resolvedModule;
    if (!pkg || !path.resolve(pkg.resolvedFileName).startsWith(remote + path.sep))
      return yield* new FeatureTypesError({ message: `Missing bundled contract for ${key}.` });
    yield* nonempty(pkg.resolvedFileName);
    // MF 2.9.4 adds a default re-export even for named-only modules.
    paths[key] = ["./" + appRemoteName + "/compiled-types/" + name + ".d.ts"];
  }
  yield* fs.writeFileString(
    path.join(types, "tsconfig.json"),
    (yield* encodeJson({ compilerOptions: { paths } })) + "\n",
  );
  yield* fs.rename(types, destination);
}, Effect.scoped);

const target = Argument.Literals("target", ["web", "node"]);
const output = Argument.String("output");
const command = Command.make("feature-types").pipe(
  Command.withSubcommands([
    Command.make("generate", { target, output }, (args) => generate(args.target, args.output)).pipe(
      Command.withDescription("Generate the MF archive for a T3 feature host."),
    ),
    Command.make(
      "consume",
      { target, archive: Argument.Directory("archive", { mustExist: true }), output },
      (args) => consume(args.target, args.archive, args.output),
    ).pipe(
      Command.withDescription("Extract a trusted offline pair into a new plugin types directory."),
    ),
  ]),
);
if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

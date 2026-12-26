#!/usr/bin/env node

import * as NodeModule from "node:module";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { appModules, appRemoteName, appShareKey } from "@t3tools/plugin-api/federation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Digest from "effect/crypto/Digest";
import * as Base64 from "effect/encoding/Base64";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import JSZip from "jszip";
import ts from "typescript-legacy";

type Target = "web" | "node";

class FeatureTypesError extends Schema.TaggedError<FeatureTypesError>()("FeatureTypesError", {
  message: Schema.String,
}) {}

const exposesFor = (target: Target) =>
  Object.entries(appModules).flatMap(([name, entry]) => (target in entry ? [name] : []));

/** Modules only the published remote has. Their types are in `t3-api/types`, not in a package. */
const remoteOnly = (target: Target) => (target === "node" ? ["build", "testing"] : []);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodePackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      types: Schema.optionalKey(Schema.String),
      exports: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Union([Schema.String, Schema.Struct({ types: Schema.String })]),
        ),
      ),
    }),
  ),
);

function mfCli() {
  // The workspace installs Federation under the example. An extracted SDK hoists it.
  const example = NodeModule.createRequire(
    new URL("../../examples/plugin-thread-context/package.json", import.meta.url),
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

// Declarations keep a module's implementation, and the packages only that uses, out of a plugin's
// type check. TypeScript cannot declare some files, such as contracts whose Effect schemas exceed
// its serialization limit (TS7056). Those ship as source, which keeps their inferred types.
const stageContracts = Effect.fn("FeatureTypes.stageContracts")(function* (
  names: string[],
  modules: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packages = yield* path.fromFileUrl(new URL("../../packages", import.meta.url));
  // plugin-api depends on every package that provides a t3_api module.
  const importer = path.join(packages, "plugin-api/src/federation.ts");
  const entries: string[] = [];
  for (const name of names) {
    const { resolvedModule } = ts.resolveModuleName(
      appShareKey(name),
      importer,
      { moduleResolution: ts.ModuleResolutionKind.Bundler },
      ts.sys,
    );
    if (!resolvedModule)
      return yield* new FeatureTypesError({ message: `Cannot resolve ${appShareKey(name)}.` });
    entries.push(resolvedModule.resolvedFileName);
  }
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
    strict: true,
    exactOptionalPropertyTypes: true,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    types: ["node"],
    typeRoots: [path.join(packages, "plugin-api/node_modules/@types")],
    declaration: true,
    emitDeclarationOnly: true,
  };
  const workspaceFiles = ts
    .createProgram(entries, options)
    .getSourceFiles()
    .flatMap(({ fileName }) => {
      const relative = path.relative(packages, fileName).split(path.sep).join("/");
      return /^\.\.|node_modules\//.test(relative) ? [] : [{ fileName, relative }];
    });
  // TypeScript emits nothing for a file it found through a node_modules link, unless it is a root.
  const program = ts.createProgram(
    workspaceFiles.map(({ fileName }) => fileName),
    options,
  );
  const declarationsFor = (file: ts.SourceFile) => {
    let text: string | undefined;
    const { diagnostics } = program.emit(
      file,
      (_name, content) => {
        text = content;
      },
      undefined,
      true,
    );
    return diagnostics.length ? undefined : text;
  };
  yield* fs.makeDirectory(modules, { recursive: true });
  yield* fs.copyFile(path.join(packages, "../LICENSE"), path.join(modules, "../LICENSE"));
  const included = new Map<string, Map<string, string>>();
  for (const { fileName, relative } of workspaceFiles) {
    const file = program.getSourceFile(fileName);
    const pkg = relative.split("/")[0];
    if (!file || !pkg) continue;
    const source = pkg === "contracts" || file.isDeclarationFile || relative.endsWith(".json");
    const declarations = source ? undefined : declarationsFor(file);
    const name = declarations === undefined ? relative : relative.replace(/\.tsx?$/, ".d.ts");
    const dest = path.join(modules, "@t3tools", name);
    yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
    yield* fs.writeFileString(dest, declarations ?? file.text);
    const files = included.get(pkg) ?? new Map<string, string>();
    included.set(pkg, files.set("." + relative.slice(pkg.length), "." + name.slice(pkg.length)));
  }
  for (const [pkg, files] of included) {
    if (pkg === "pr-review-plugin-api")
      yield* fs.copyFile(
        path.join(packages, pkg, "LICENSE"),
        path.join(modules, "@t3tools", pkg, "LICENSE"),
      );
    const source = yield* decodePackage(
      yield* fs.readFileString(path.join(packages, pkg, "package.json")),
    );
    const exports = Object.fromEntries(
      Object.entries(source.exports ?? { ".": source.types ?? "" }).flatMap(([name, entry]) => {
        const types = files.get(typeof entry === "string" ? entry : entry.types);
        return types ? [[name, { types }]] : [];
      }),
    );
    yield* fs.writeFileString(
      path.join(modules, "@t3tools", pkg, "package.json"),
      yield* encodeJson({ name: "@t3tools/" + pkg, type: "module", exports }),
    );
  }
});

const workspace = Effect.fn("FeatureTypes.workspace")(function* (output: string, refresh = false) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destination = path.resolve(output);
  if (!refresh && (yield* fs.exists(destination)))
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
  for (const name of remoteOnly(target)) {
    const entry = path.join(rootDir, name + ".ts");
    yield* fs.copyFile(
      yield* path.fromFileUrl(new URL(`../t3-api/types/${name}.ts`, import.meta.url)),
      entry,
    );
    exposes["./" + name] = entry;
  }
  const dist = path.join(cwd, "dist");
  const modules = path.join(dist, "@mf-types/node_modules");
  yield* stageContracts(names, modules);
  yield* fs.symlink(path.join(modules, "@t3tools"), path.join(cwd, "node_modules/@t3tools"));
  const peers = NodeModule.createRequire(import.meta.resolve("@t3tools/plugin-api/federation"));
  for (const peer of target === "web"
    ? ["effect", "react", "@types/react"]
    : ["effect", "@module-federation/runtime"]) {
    const link = path.join(cwd, "node_modules", peer);
    yield* fs.makeDirectory(path.dirname(link), { recursive: true });
    yield* fs.symlink(path.dirname(peers.resolve(peer + "/package.json")), link);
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
  yield* nonempty(path.join(dist, "@mf-types.d.ts"));
  const archive = path.join(dist, "@mf-types.zip");
  const bytes = yield* nonempty(archive);
  // MF uses local file mtimes. Keep the SDK reproducible without changing any declarations.
  const normalized = yield* Effect.tryPromise({
    try: async () => {
      const zip = await JSZip.loadAsync(bytes);
      const date = DateTime.toDateUtc(DateTime.makeUnsafe("1985-10-26T08:15:00Z"));
      for (const entry of Object.values(zip.files)) entry.date = date;
      return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    },
    catch: (error) => new FeatureTypesError({ message: String(error) }),
  });
  yield* fs.writeFile(archive, normalized);
  yield* fs.rename(dist, destination);
}, Effect.scoped);

const marker = ".t3-feature-types";

// Only replace an intact tree previously written for this target. In particular, a typo
// in the output path must never turn a plugin's working directory into a staging area.
const fingerprint = Effect.fn("FeatureTypes.fingerprint")(function* (target: Target, root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const entries: string[] = [target];
  for (const relative of (yield* fs.readDirectory(root, { recursive: true })).sort()) {
    if (relative === marker) continue;
    const file = path.join(root, relative);
    const { type } = yield* fs.lstat(file);
    if (type === "Directory") entries.push(relative + "/");
    else if (type === "File")
      entries.push(relative, yield* digest.digestHex(Digest.sha256, yield* fs.readFile(file)));
    else return yield* new FeatureTypesError({ message: `Unexpected type entry: ${relative}.` });
  }
  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(entries.join("\0")));
}, Effect.provide(Digest.layerWebCrypto));

const publish = Effect.fn("FeatureTypes.publish")(function* (
  target: Target,
  types: string,
  destination: string,
  refresh: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const next = yield* fingerprint(target, types);
  yield* fs.writeFileString(path.join(types, marker), next);
  if (!(yield* fs.exists(destination))) return yield* fs.rename(types, destination);
  const previous = path.join(destination, marker);
  if (
    !refresh ||
    (yield* fs.lstat(destination)).type !== "Directory" ||
    !(yield* fs.exists(previous)) ||
    (yield* fs.lstat(previous)).type !== "File" ||
    (yield* fs.readFileString(previous)) !== (yield* fingerprint(target, destination))
  )
    return yield* new FeatureTypesError({
      message: "Refusing to replace modified or unrelated types.",
    });
  if ((yield* fs.readFileString(previous)) === next) return;

  // Keep the backup outside scoped cleanup in case even the rollback rename fails.
  const backup = path.dirname(types) + "-previous";
  yield* Effect.gen(function* () {
    yield* fs.rename(destination, backup);
    yield* fs
      .rename(types, destination)
      .pipe(Effect.tapError(() => fs.rename(backup, destination)));
    yield* fs.remove(backup, { recursive: true });
  }).pipe(Effect.uninterruptible);
});

export const consume = Effect.fn("FeatureTypes.consume")(function* (
  target: Target,
  archive: string,
  output: string,
  refresh = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { cwd, destination } = yield* workspace(output, refresh);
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
  const index = path.join(types, "index.d.ts");
  const apiFile = path.join(remote, "apis.d.ts");
  yield* nonempty(index);
  yield* nonempty(apiFile);
  const paths: Record<string, string[]> = {};
  for (const name of [...exposesFor(target), ...remoteOnly(target)]) {
    const key = appRemoteName + "/" + name;
    yield* nonempty(path.join(remote, name + ".d.ts"));
    const declaration = path.join(remote, "compiled-types", name + ".d.ts");
    yield* nonempty(declaration);
    // MF 2.9.4 adds a default re-export even for named-only modules.
    paths[key] = ["./" + appRemoteName + "/compiled-types/" + name + ".d.ts"];
    if (remoteOnly(target).includes(name)) continue;
    const pkg = ts.resolveModuleName(
      appShareKey(name),
      declaration,
      { moduleResolution: ts.ModuleResolutionKind.Bundler },
      ts.sys,
    ).resolvedModule;
    if (!pkg || !path.resolve(pkg.resolvedFileName).startsWith(remote + path.sep))
      return yield* new FeatureTypesError({ message: `Missing bundled contract for ${key}.` });
    yield* nonempty(pkg.resolvedFileName);
  }
  // A partial API file can list every RemoteKey but omit PackageType. Check MF's
  // actual overloads before publishing, even when the author uses skipLibCheck.
  const program = ts.createProgram([index], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
    types: [],
    lib: ["lib.es5.d.ts"],
    paths: Object.fromEntries(
      Object.entries(paths).map(([name, files]) => [
        name,
        files.map((file) => path.resolve(types, file)),
      ]),
    ),
  });
  const apiSource = program.getSourceFile(apiFile);
  const remoteKeys = apiSource?.statements.find(
    (statement) => ts.isTypeAliasDeclaration(statement) && statement.name.text === "RemoteKeys",
  );
  const keys = remoteKeys && program.getTypeChecker().getTypeAtLocation(remoteKeys);
  if (!apiSource || !keys?.isUnion() || keys.types.length !== Object.keys(paths).length)
    return yield* new FeatureTypesError({ message: `Unexpected ${target} MF API keys.` });
  const diagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(program.getSourceFile(index)),
    ...program.getSemanticDiagnostics(apiSource),
  ];
  if (diagnostics[0])
    return yield* new FeatureTypesError({
      message: ts.flattenDiagnosticMessageText(diagnostics[0].messageText, "\n"),
    });
  for (const [name, files] of Object.entries(paths)) {
    if (
      !keys.types.some((key) => key.isStringLiteral() && key.value === name) ||
      !program.getSourceFile(path.resolve(types, files[0]!))
    )
      return yield* new FeatureTypesError({ message: `Missing API type for ${name}.` });
  }
  yield* fs.writeFileString(
    path.join(types, "tsconfig.json"),
    (yield* encodeJson({ compilerOptions: { paths } })) + "\n",
  );
  yield* publish(target, types, destination, refresh);
}, Effect.scoped);

export const sync = Effect.fn("FeatureTypes.sync")(function* (
  target: Target,
  output: string,
  archive?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = archive ?? path.join(yield* fs.makeTempDirectoryScoped(), target);
  if (!archive) yield* generate(target, source);
  yield* consume(target, source, output, true);
  yield* Console.log(`Synchronized ${target} feature types at ${output}.`);
}, Effect.scoped);

const watch = Effect.fn("FeatureTypes.watch")(function* (
  target: Target,
  output: string,
  archive?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packages = yield* path.fromFileUrl(new URL("../../packages", import.meta.url));
  const inputs = archive
    ? [archive]
    : ["plugin-api/src", "contracts/src", "pr-review-plugin-api"].map((dir) =>
        path.join(packages, dir),
      );
  const ready = yield* Deferred.make<void>();
  let remaining = inputs.length;
  const changes = inputs.map((dir) =>
    fs
      .watch(dir, {
        recursive: !archive,
        onReady: () => {
          if (--remaining === 0) Deferred.doneUnsafe(ready, Exit.void);
        },
      })
      .pipe(
        Stream.filter(({ path: file }) =>
          archive
            ? ["@mf-types.zip", "@mf-types.d.ts"].includes(path.basename(file))
            : /\.tsx?$/.test(file),
        ),
      ),
  );
  // Re-read the host's share tables in a fresh process on each save. A failed build
  // leaves the last good declarations in place and the next save retries it.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(
    yield* HostProcess.ExecutablePath,
    [import.meta.filename, "sync", target, output, ...(archive ? ["--archive", archive] : [])],
    { stdout: "inherit", stderr: "inherit" },
  );
  yield* Stream.mergeAll(changes, { concurrency: "unbounded" }).pipe(
    Stream.merge(Stream.fromEffect(Deferred.await(ready))),
    Stream.debounce("150 millis"),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() => spawner.exitCode(command)),
  );
});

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
    Command.make(
      "sync",
      {
        target,
        output,
        archive: Flag.Directory("archive", { mustExist: true }).pipe(Flag.optional),
        watch: Flag.Boolean("watch").pipe(Flag.withDefault(false)),
      },
      (args) =>
        (args.watch ? watch : sync)(args.target, args.output, Option.getOrUndefined(args.archive)),
    ).pipe(
      Command.withDescription(
        "Refresh plugin types from host sources or a trusted --archive directory. Use --watch for live updates.",
      ),
    ),
  ]),
);
if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

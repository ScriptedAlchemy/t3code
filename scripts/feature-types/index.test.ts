import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "effect-rstest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import ts from "typescript-legacy";
import { consume, generate, sync } from "./index.ts";

type Target = Parameters<typeof generate>[0];

/** Logs on every exit, so a timed-out run still names the phase it stopped in. */
const logDuration =
  (phase: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      return yield* self.pipe(
        Effect.onExit((exit) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.logInfo(`feature-types: ${phase} ${exit._tag} after ${now - started}ms`),
          ),
        ),
      );
    });

class Archive extends Context.Service<Archive, { readonly directory: string }>()(
  "@t3tools/scripts/feature-types/index.test/Archive",
) {}

class Consumer extends Context.Service<
  Consumer,
  { readonly directory: string; readonly types: string }
>()("@t3tools/scripts/feature-types/index.test/Consumer") {}

const layerArchive = (target: Target) =>
  Layer.effect(
    Archive,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join(yield* fs.makeTempDirectoryScoped(), "release");
      yield* generate(target, directory).pipe(logDuration(`${target} generate`));
      return { directory };
    }),
  );

const layerConsumer = (target: Target) =>
  Layer.effect(
    Consumer,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const archive = yield* Archive;
      const directory = path.join(yield* fs.makeTempDirectoryScoped(), "plugin");
      const types = path.join(directory, "@mf-types");
      yield* consume(target, archive.directory, types).pipe(logDuration(`${target} consume`));
      return { directory, types };
    }),
  );

/** A private copy of the generated archive and published types, for tests that change them. */
const copyPublished = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const archive = path.join(cwd, "release");
  const types = path.join(cwd, "@mf-types");
  yield* fs.makeDirectory(archive);
  for (const name of ["@mf-types.zip", "@mf-types.d.ts"])
    yield* fs.copyFile(path.join((yield* Archive).directory, name), path.join(archive, name));
  yield* fs.copy((yield* Consumer).types, types);
  return {
    archive,
    types,
    api: path.join(archive, "@mf-types.d.ts"),
    published: path.join(types, "t3_api/apis.d.ts"),
  };
});

// Generating and consuming each run in their own setup hook, so neither spends a test's time.
describe.each(["web", "node"] as const)("%s feature types", (target) => {
  // One generate compiles for about 45s on CI and has run about 3x slower when the host is overloaded.
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CPU-bound compile, not a hidden wait.
  it.layer(layerArchive(target).pipe(Layer.provideMerge(NodeServices.layer)), {
    excludeTestServices: true,
    timeout: 180_000,
  })("generated archive", (it) => {
    it.layer(layerConsumer(target))("consumed by a plugin", (it) => {
      it.effect(`types only the ${target} t3_api exports in a standalone plugin`, () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { directory: consumer } = yield* Consumer;

          const peers = yield* path.fromFileUrl(
            new URL("../../packages/plugin-api/node_modules", import.meta.url),
          );
          for (const pkg of [
            "effect",
            "@module-federation/runtime",
            "@types/node",
            ...(target === "web" ? ["react", "@types/react"] : []),
          ]) {
            const dest = path.join(consumer, "node_modules", pkg);
            yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
            yield* fs.symlink(yield* fs.realPath(path.join(peers, pkg)), dest);
          }

          const entry = path.join(consumer, "entry.ts");
          const wrong = target === "web" ? "feature-server" : "feature-client";
          const valid =
            target === "web"
              ? `
        import { useFeatureClient } from "t3_api/feature-client";
        import { PluginSwitch, PluginGenerationModelPicker, type PullRequestCodePosition } from "t3_api/ui";
        import { createElement } from "react";
        createElement(PluginSwitch, { label: "Enable", checked: false, onCheckedChange: () => {} });
        createElement(PluginGenerationModelPicker, {
          label: "Model", value: "", options: [{ value: "", label: "Choose" }], onValueChange: () => {},
        });
        const position: PullRequestCodePosition = { side: "right", line: 1 };
        useFeatureClient().availability;
        // @ts-expect-error no arbitrary side or untyped PR dependency
        const invalid: PullRequestCodePosition = { side: "outside", line: 1 };
      `
              : `
        import { implementFeatureOperation } from "t3_api/feature-server";
        import { parseCliArgs } from "t3_api/cli-args";
        import type { ProviderHost } from "t3_api/provider-host";
        import { federation, release } from "t3_api/build";
        import { featureNodeShares, loadNodePluginArtifact } from "t3_api/testing";
        const digest: string = release.apiDigest;
        const filename: string = federation({ name: "plugin", exposes: {}, target: "node" }).filename;
        // @ts-expect-error no such kind of plugin
        federation({ name: "plugin", exposes: {}, host: "outside" });
        const artifact = { entry: "http://127.0.0.1/mf-manifest.json", expose: "./server" };
        loadNodePluginArtifact({ pluginId: "p", releaseId: "r", artifact }, featureNodeShares);
        // @ts-expect-error a release ID is required
        loadNodePluginArtifact({ pluginId: "p", artifact }, featureNodeShares);
        const positionals: string[] = parseCliArgs("a").positionals;
        // @ts-expect-error a host module keeps its real type
        const host: ProviderHost["Service"] = "host";
        import * as Effect from "effect/Effect";
        implementFeatureOperation(op, s => Effect.succeed(s.length));
        // @ts-expect-error operation output must be numeric
        implementFeatureOperation(op, s => Effect.succeed(s));
      `;
          yield* fs.writeFileString(
            entry,
            `
        import { defineFeatureOperation } from "t3_api/feature";
        import { PLUGIN_OPERATION_MAX_BYTES } from "t3_api/contracts";
        import * as Schema from "effect/Schema";
        import { loadRemote } from "@module-federation/runtime";
        const op = defineFeatureOperation({
          localId:"read",version:"1",access:"read",scope:"thread",
          input:Schema.String,output:Schema.Number,error:Schema.String,
        });
        ${valid}
        const api = await loadRemote("t3_api/feature");
        api.defineFeatureOperation(op);
        // @ts-expect-error MF literal overload must preserve the named exports
        api.unknownMember();
        // @ts-expect-error the plugin has no private workspace dependencies
        import * as privateApi from "@t3tools/plugin-api/feature";
        // @ts-expect-error inaccessible on this host
        import * as wrong from "t3_api/${wrong}";
        // @ts-expect-error no implicit any through a missing contracts package
        const bad: false = PLUGIN_OPERATION_MAX_BYTES;
        // @ts-expect-error unknown named export
        import { wrongName } from "t3_api/feature";
      `,
          );
          const config = ts.parseJsonConfigFileContent(
            {
              extends: "./@mf-types/tsconfig.json",
              compilerOptions: {
                strict: true,
                noEmit: true,
                skipLibCheck: true,
                exactOptionalPropertyTypes: true,
                allowImportingTsExtensions: true,
                module: "ESNext",
                moduleResolution: "Bundler",
                target: "ESNext",
                types: ["node"],
              },
              files: ["entry.ts", "@mf-types/index.d.ts"],
            },
            ts.sys,
            consumer,
          );
          assert.deepEqual(config.errors, []);
          const diagnostics = yield* Effect.sync(() => {
            const program = ts.createProgram(config.fileNames, config.options);
            const source = program.getSourceFile(entry);
            assert.isDefined(source);
            return [
              ...program.getSyntacticDiagnostics(source),
              ...program.getSemanticDiagnostics(source),
            ];
          }).pipe(logDuration(`${target} type check`));
          assert.deepEqual(
            diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
            [],
          );
        }),
      );

      if (target !== "web") return;

      it.effect("sync keeps the published types when the archive is partial", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { api, archive, types } = yield* copyPublished;
          // Include the publication marker as well as every generated declaration.
          const snapshot = Effect.gen(function* () {
            const entries = [];
            for (const name of (yield* fs.readDirectory(types, { recursive: true })).sort()) {
              const file = path.join(types, name);
              const { type } = yield* fs.lstat(file);
              entries.push({
                name,
                type,
                bytes: type === "File" ? yield* fs.readFile(file) : undefined,
              });
            }
            return entries;
          });
          const complete = yield* fs.readFileString(api);
          const previous = yield* snapshot;
          yield* fs.writeFileString(api, complete.slice(0, complete.indexOf("type PackageType")));
          const partial = yield* Effect.flip(sync(target, types, archive)).pipe(
            logDuration("web sync of a partial archive"),
          );
          assert.match(partial.message, /PackageType/);
          assert.deepEqual(yield* snapshot, previous);
        }),
      );

      it.effect("sync publishes a changed archive", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { api, archive, published, types } = yield* copyPublished;
          const previous = yield* fs.readFileString(published);
          yield* fs.writeFileString(api, (yield* fs.readFileString(api)) + "\n");
          yield* sync(target, types, archive).pipe(logDuration("web sync of a changed archive"));
          assert.equal(yield* fs.readFileString(published), previous + "\n");
        }),
      );

      it.effect("sync refuses to replace modified types", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { archive, types } = yield* copyPublished;
          const local = path.join(types, "local.ts");
          yield* fs.writeFileString(local, "export {}");
          const modified = yield* Effect.flip(sync(target, types, archive)).pipe(
            logDuration("web sync over modified types"),
          );
          assert.match(modified.message, /modified or unrelated/);
          assert.equal(yield* fs.readFileString(local), "export {}");
        }),
      );
    });
  });
});

it.live("rejects an empty MF result before publishing the consumer tree", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const dest = path.join(cwd, "@mf-types");
    yield* fs.writeFileString(path.join(cwd, "@mf-types.zip"), "");
    const error = yield* Effect.flip(consume("web", cwd, dest));
    assert.match(error.message, /Empty type artifact/);
    assert.isFalse(yield* fs.exists(dest));
  }).pipe(Effect.provide(NodeServices.layer)),
);

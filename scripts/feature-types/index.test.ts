import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import ts from "typescript-legacy";
import { consume, generate, sync } from "./index.ts";

it.live.each(["web", "node"] as const)(
  "types only the %s t3_api exports in a standalone plugin",
  (target) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const archive = path.join(cwd, "release");
      const consumer = path.join(cwd, "plugin");
      const types = path.join(consumer, "@mf-types");
      yield* generate(target, archive);
      yield* consume(target, archive, types);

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
        import type { PullRequestCodePosition } from "t3_api/ui";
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
      const program = ts.createProgram(config.fileNames, config.options);
      const source = program.getSourceFile(entry);
      assert.isDefined(source);
      const diagnostics = [
        ...program.getSyntacticDiagnostics(source),
        ...program.getSemanticDiagnostics(source),
      ];
      assert.deepEqual(
        diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
        [],
      );
      if (target === "web") {
        const api = path.join(archive, "@mf-types.d.ts");
        const complete = yield* fs.readFileString(api);
        const published = path.join(types, "t3_api/apis.d.ts");
        const previous = yield* fs.readFileString(published);
        yield* fs.writeFileString(api, complete.slice(0, complete.indexOf("type PackageType")));
        const partial = yield* Effect.flip(sync(target, types, archive));
        assert.match(partial.message, /PackageType/);
        assert.equal(yield* fs.readFileString(published), previous);

        yield* fs.writeFileString(api, complete + "\n");
        yield* sync(target, types, archive);
        assert.equal(yield* fs.readFileString(published), previous + "\n");
        const local = path.join(types, "local.ts");
        yield* fs.writeFileString(local, "export {}");
        const modified = yield* Effect.flip(sync(target, types, archive));
        assert.match(modified.message, /modified or unrelated/);
        assert.equal(yield* fs.readFileString(local), "export {}");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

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

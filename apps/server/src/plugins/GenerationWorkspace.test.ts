import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { readFiles } from "./GenerationWorkspace.ts";

it.effect("reads committed files at one revision and refuses every other filesystem input", () =>
  Effect.gen(function* () {
    const git = yield* VcsProcess.VcsProcess;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-workspace-" });
    const run = (args: string[]) =>
      git.run({ operation: "test.generation-workspace", command: "git", args, cwd });
    yield* run(["init"]);
    yield* fs.writeFileString(path.join(cwd, "example.txt"), "committed content");
    yield* fs.writeFileString(path.join(cwd, "large.txt"), "x".repeat(16_385));
    yield* fs.writeFileString(path.join(cwd, "binary.txt"), "binary\0data");
    yield* fs.writeFileString(path.join(cwd, "untracked.txt"), "untracked content");
    const nested = path.join(cwd, "nested");
    yield* fs.makeDirectory(nested);
    yield* fs.writeFileString(path.join(nested, "example.txt"), "subfolder content");
    yield* run(["add", "--", "example.txt", "large.txt", "binary.txt", "nested/example.txt"]);
    // Construct a symlink entry in Git without requiring OS permission to create links.
    const link = yield* git.run({
      operation: "test.generation-workspace",
      command: "git",
      cwd,
      args: ["hash-object", "-w", "--stdin"],
      stdin: "example.txt",
    });
    yield* run(["update-index", "--add", "--cacheinfo", "120000", link.stdout.trim(), "link"]);
    yield* run([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-m",
      "fixture",
    ]);
    yield* fs.writeFileString(path.join(cwd, "example.txt"), "working tree edit");
    const read = (files: string[]) => readFiles(git, cwd, files, () => Effect.void);
    assert.include(yield* read(["example.txt"]), '"text":"committed content"');
    const scoped = yield* readFiles(git, nested, ["example.txt"], () => Effect.void, {
      root: cwd,
      gitDirectory: path.join(cwd, ".git"),
    });
    assert.include(scoped, '"text":"subfolder content"');
    for (const name of [
      "large.txt",
      "binary.txt",
      "untracked.txt",
      "link",
      "../example.txt",
      "/absolute",
      "*.txt",
      ".git/config",
      "nested/../example.txt",
    ]) {
      assert.equal((yield* read([name]).pipe(Effect.flip)).code, "invalid-input");
    }
    let checks = 0;
    const fenced = yield* readFiles(git, cwd, ["example.txt"], () => {
      checks++;
      return checks > 1
        ? Effect.fail(new FeatureGenerationError({ code: "stale", retryable: false }))
        : Effect.void;
    }).pipe(Effect.flip);
    assert.equal(fenced.code, "stale");
  }).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

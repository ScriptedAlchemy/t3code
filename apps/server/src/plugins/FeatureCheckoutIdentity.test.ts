import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as FeatureCheckoutIdentity from "./FeatureCheckoutIdentity.ts";

const layerTest = FeatureCheckoutIdentity.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const git = Effect.fn("test.checkoutIdentity.git")(function* (
  cwd: string,
  args: readonly string[],
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  yield* vcs.run({
    operation: "test.checkoutIdentity.git",
    command: "git",
    cwd,
    args,
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    },
  });
});

const commit = (cwd: string, message: string) =>
  git(cwd, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    message,
  ]);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const service = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
  const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkout-identity-" });
  const repo = paths.join(fixture, "repo");
  yield* fs.makeDirectory(repo);
  yield* git(repo, ["init", "--template="]);
  return { fs, paths, service, fixture, repo };
});

describe("feature checkout identity", () => {
  it.live("captures and verifies the main checkout across file edits and commits", () =>
    Effect.gen(function* () {
      const { fs, paths, service, repo } = yield* setup;
      yield* commit(repo, "initial");
      const identity = yield* service.capture(repo);
      expect(identity.path).toBe(repo);
      expect(identity.root).toBe(yield* fs.realPath(repo));
      yield* service.verify(identity);

      yield* fs.writeFileString(paths.join(repo, "notes.txt"), "notes\n");
      yield* service.verify(identity);

      yield* git(repo, ["add", "notes.txt"]);
      yield* commit(repo, "add notes");
      yield* service.verify(identity);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("captures and verifies a linked worktree", () =>
    Effect.gen(function* () {
      const { fs, paths, service, fixture, repo } = yield* setup;
      yield* commit(repo, "initial");
      const checkout = paths.join(fixture, "linked");
      yield* git(repo, ["worktree", "add", "--detach", checkout]);

      const identity = yield* service.capture(checkout);
      expect(identity.root).toBe(yield* fs.realPath(checkout));
      expect(identity.key).not.toBe((yield* service.capture(repo)).key);
      yield* service.verify(identity);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("refuses a repository subdirectory, a non-Git folder, and invalid paths", () =>
    Effect.gen(function* () {
      const { fs, paths, service, fixture, repo } = yield* setup;
      const subdirectory = paths.join(repo, "subdirectory");
      const file = paths.join(fixture, "file");
      yield* fs.makeDirectory(subdirectory);
      yield* fs.writeFileString(file, "");

      for (const path of [
        subdirectory,
        fixture,
        file,
        paths.join(fixture, "missing"),
        "relative",
      ]) {
        expect(yield* Effect.flip(service.capture(path))).toMatchObject({
          _tag: "FeatureCheckoutIdentityError",
          reason: "unavailable",
        });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.skipIf(!symlinksSupported)(
    "resolves a symlink to the real checkout root and preserves the requested path",
    () =>
      Effect.gen(function* () {
        const { fs, paths, service, fixture, repo } = yield* setup;
        const alias = paths.join(fixture, "alias");
        yield* fs.symlink(repo, alias);

        const identity = yield* service.capture(alias);
        expect(identity.path).toBe(alias);
        expect(identity.root).toBe(yield* fs.realPath(repo));
        expect(identity.key).toBe((yield* service.capture(repo)).key);
        yield* service.verify(identity);
      }).pipe(Effect.provide(layerTest)),
  );
});

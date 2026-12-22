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

const git = Effect.fn("test.checkoutReplacement.git")(function* (
  cwd: string,
  args: readonly string[],
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  yield* vcs.run({
    operation: "test.checkoutReplacement.git",
    command: "git",
    cwd,
    args,
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    },
  });
});

const initRepository = Effect.fn("test.checkoutReplacement.initRepository")(function* (
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(path);
  yield* git(path, ["init", "--template="]);
  yield* git(path, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  ]);
});

// Holding the replaced directory open stops the filesystem from reusing its inode for the replacement.
const holdOpen = (path: string) =>
  FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.open(path, { flag: "r" })));

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const service = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
  const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkout-replacement-" });
  const repo = paths.join(fixture, "repo");
  yield* initRepository(repo);
  return { fs, paths, service, fixture, repo };
});

const expectReplacementRefused = Effect.fn("test.checkoutReplacement.expectRefused")(function* (
  identity: FeatureCheckoutIdentity.CheckoutIdentity,
) {
  const service = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
  expect(yield* Effect.flip(service.verify(identity))).toMatchObject({
    _tag: "FeatureCheckoutIdentityError",
    reason: "changed",
  });
});

describe("feature checkout identity replacement", () => {
  it.live("refuses a checkout deleted and initialized again at the same path", () =>
    Effect.gen(function* () {
      const { fs, service, repo } = yield* setup;
      const identity = yield* service.capture(repo);
      yield* service.verify(identity);
      yield* holdOpen(repo);

      yield* fs.remove(repo, { recursive: true });
      yield* initRepository(repo);

      yield* service.capture(repo);
      yield* expectReplacementRefused(identity);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("refuses a linked worktree removed and added again at the same path", () =>
    Effect.gen(function* () {
      const { paths, service, fixture, repo } = yield* setup;
      const linked = paths.join(fixture, "linked");
      yield* git(repo, ["worktree", "add", "--detach", linked]);
      const identity = yield* service.capture(linked);
      yield* service.verify(identity);
      yield* holdOpen(linked);

      yield* git(repo, ["worktree", "remove", linked]);
      yield* git(repo, ["worktree", "add", "--detach", linked]);

      yield* service.capture(linked);
      yield* expectReplacementRefused(identity);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("refuses another repository's clone moved into the checkout path", () =>
    Effect.gen(function* () {
      const { fs, paths, service, fixture, repo } = yield* setup;
      const other = paths.join(fixture, "other");
      const clone = paths.join(fixture, "clone");
      yield* initRepository(other);
      yield* git(fixture, ["clone", "--quiet", "--template=", other, clone]);
      const identity = yield* service.capture(repo);
      yield* service.verify(identity);

      yield* fs.rename(repo, paths.join(fixture, "original"));
      yield* fs.rename(clone, repo);

      yield* service.capture(repo);
      yield* expectReplacementRefused(identity);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.skipIf(!symlinksSupported)(
    "refuses a symlinked path retargeted to another checkout",
    () =>
      Effect.gen(function* () {
        const { fs, paths, service, fixture, repo } = yield* setup;
        const other = paths.join(fixture, "other");
        const alias = paths.join(fixture, "alias");
        const nextAlias = paths.join(fixture, "alias-next");
        yield* initRepository(other);
        yield* fs.symlink(repo, alias);
        const identity = yield* service.capture(alias);
        yield* service.verify(identity);

        yield* fs.symlink(other, nextAlias);
        yield* fs.rename(nextAlias, alias);

        yield* service.capture(alias);
        yield* expectReplacementRefused(identity);
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("refuses a linked worktree whose .git file now points to another repository", () =>
    Effect.gen(function* () {
      const { fs, paths, service, fixture, repo } = yield* setup;
      const linked = paths.join(fixture, "linked");
      const other = paths.join(fixture, "other");
      const otherLinked = paths.join(fixture, "other-linked");
      yield* git(repo, ["worktree", "add", "--detach", linked]);
      yield* initRepository(other);
      yield* git(other, ["worktree", "add", "--detach", otherLinked]);
      const identity = yield* service.capture(linked);
      yield* service.verify(identity);

      const otherPointer = yield* fs.readFileString(paths.join(otherLinked, ".git"));
      yield* fs.writeFileString(paths.join(linked, ".git"), otherPointer);

      // The other repository never named this folder, so it is not a checkout to capture either.
      expect(yield* Effect.flip(service.capture(linked))).toMatchObject({
        reason: "unproven-checkout",
      });
      yield* expectReplacementRefused(identity);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("refuses a checkout that was deleted", () =>
    Effect.gen(function* () {
      const { fs, service, repo } = yield* setup;
      const identity = yield* service.capture(repo);
      yield* service.verify(identity);

      yield* fs.remove(repo, { recursive: true });

      yield* expectReplacementRefused(identity);
    }).pipe(Effect.provide(layerTest)),
  );
});

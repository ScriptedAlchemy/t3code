import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { materializeHomeOverlay, sameContent, type OverlayPolicy } from "./homeOverlay.ts";

const allowListPolicy: OverlayPolicy = {
  shared: () => [
    { name: "settings.json", adopt: { _tag: "Conflict" } },
    { name: "plugins", adopt: { _tag: "Conflict" }, ensureDirectory: true },
    { name: "credentials.json", adopt: { _tag: "Conflict" } },
  ],
  mustBeReal: ["credentials.json"],
  healIfLinked: [],
};

const makeHomes = Effect.fn("homeOverlay.test.makeHomes")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-home-overlay-" });
  return { sharedRoot: path.join(root, "shared"), accountDir: path.join(root, "account") };
});

const linkTarget = Effect.fn("homeOverlay.test.linkTarget")(function* (linkPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readLink(linkPath).pipe(Effect.orElseSucceed(() => undefined));
});

it.layer(NodeServices.layer)("materializeHomeOverlay", (it) => {
  describe("active overlay", () => {
    it.effect.skipIf(!symlinksSupported)(
      "links only the policy's entries and never its private names",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedRoot, accountDir } = yield* makeHomes();
          yield* fileSystem.makeDirectory(path.join(sharedRoot, "projects"), { recursive: true });

          yield* materializeHomeOverlay({
            sharedRoot,
            accountDir,
            policy: allowListPolicy,
          });

          expect(yield* linkTarget(path.join(accountDir, "settings.json"))).toBe(
            path.join(sharedRoot, "settings.json"),
          );
          expect(yield* fileSystem.exists(path.join(sharedRoot, "settings.json"))).toBe(false);
          expect(yield* linkTarget(path.join(accountDir, "plugins"))).toBe(
            path.join(sharedRoot, "plugins"),
          );
          expect((yield* fileSystem.stat(path.join(sharedRoot, "plugins"))).type).toBe("Directory");
          expect(yield* fileSystem.exists(path.join(accountDir, "projects"))).toBe(false);
          expect(yield* linkTarget(path.join(accountDir, "credentials.json"))).toBeUndefined();
        }),
    );

    it.effect.skipIf(!symlinksSupported)("rejects a linked private entry before linking", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedRoot, accountDir } = yield* makeHomes();
        yield* fileSystem.makeDirectory(accountDir, { recursive: true });
        yield* fileSystem.symlink(
          path.join(sharedRoot, "credentials.json"),
          path.join(accountDir, "credentials.json"),
        );

        const error = yield* materializeHomeOverlay({
          sharedRoot,
          accountDir,
          policy: allowListPolicy,
        }).pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "HomeOverlayPrivateEntrySymlinkError",
          entryName: "credentials.json",
        });
        expect(yield* fileSystem.exists(path.join(accountDir, "plugins"))).toBe(false);
      }),
    );

    it.effect.skipIf(!symlinksSupported)("changes nothing when run again", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { sharedRoot, accountDir } = yield* makeHomes();
        const overlay = { sharedRoot, accountDir, policy: allowListPolicy };
        yield* materializeHomeOverlay(overlay);

        const mutations: Array<string> = [];
        const recordingFileSystem: FileSystem.FileSystem = {
          ...fileSystem,
          symlink: (target, link) => {
            mutations.push(`symlink ${link}`);
            return fileSystem.symlink(target, link);
          },
          remove: (target, options) => {
            mutations.push(`remove ${target}`);
            return fileSystem.remove(target, options);
          },
        };
        yield* materializeHomeOverlay(overlay).pipe(
          Effect.provideService(FileSystem.FileSystem, recordingFileSystem),
        );

        expect(mutations).toEqual([]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)("accepts a link a concurrent setup created first", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedRoot, accountDir } = yield* makeHomes();
        const racingFileSystem: FileSystem.FileSystem = {
          ...fileSystem,
          symlink: (target, link) =>
            fileSystem.symlink(target, link).pipe(Effect.andThen(fileSystem.symlink(target, link))),
        };

        yield* materializeHomeOverlay({
          sharedRoot,
          accountDir,
          policy: allowListPolicy,
        }).pipe(Effect.provideService(FileSystem.FileSystem, racingFileSystem));

        expect(yield* linkTarget(path.join(accountDir, "plugins"))).toBe(
          path.join(sharedRoot, "plugins"),
        );
      }),
    );
  });

  it.effect.skipIf(!symlinksSupported)(
    "compares trees by bytes, executable bits and link targets, ignoring Finder metadata",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedRoot, accountDir } = yield* makeHomes();
        const same = (name: string) =>
          Effect.promise(() =>
            sameContent(path, path.join(accountDir, name), path.join(sharedRoot, name)),
          );
        for (const root of [accountDir, sharedRoot]) {
          for (const name of ["equal", "bytes", "mode", "escapes"]) {
            yield* fs.makeDirectory(path.join(root, name), { recursive: true });
            yield* fs.writeFileString(path.join(root, name, "SKILL.md"), "same");
          }
          yield* fs.writeFileString(path.join(root, "outside.md"), root);
          yield* fs.symlink("../outside.md", path.join(root, "escapes", "linked.md"));
        }
        yield* fs.writeFileString(path.join(sharedRoot, "equal", ".DS_Store"), "finder");
        yield* fs.writeFileString(path.join(sharedRoot, "bytes", "SKILL.md"), "else");
        yield* fs.chmod(path.join(accountDir, "mode", "SKILL.md"), 0o755);

        expect(yield* same("equal")).toBe(true);
        expect(yield* same("bytes")).toBe(false);
        expect(yield* same("mode")).toBe(false);
        expect(yield* same("escapes")).toBe(false);
      }),
  );
});

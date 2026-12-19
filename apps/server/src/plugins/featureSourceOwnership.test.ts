import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveOwnedSource } from "./featureSourceOwnership.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-ownership-" });
  const checkout = paths.join(base, "checkout");
  const outside = paths.join(base, "outside");
  yield* fs.makeDirectory(paths.join(checkout, "src", "nested"), { recursive: true });
  yield* fs.makeDirectory(paths.join(checkout, ".git"), { recursive: true });
  yield* fs.makeDirectory(outside, { recursive: true });
  yield* fs.writeFileString(paths.join(checkout, "src", "nested", "file.ts"), "inside\n");
  yield* fs.writeFileString(paths.join(checkout, ".git", "config"), "[core]\n");
  yield* fs.writeFileString(paths.join(outside, "secret.ts"), "outside\n");
  return { fs, paths, checkout, outside };
});

const reasonOf = (checkout: string, relativePath: string) =>
  resolveOwnedSource(checkout, relativePath).pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("resolveOwnedSource", () => {
  it.live("resolves a nested file to its canonical path inside the checkout", () =>
    Effect.gen(function* () {
      const { fs, paths, checkout } = yield* fixture;
      const source = yield* resolveOwnedSource(checkout, "src/nested/file.ts");
      expect(source).toEqual({
        absolutePath: yield* fs.realPath(paths.join(checkout, "src", "nested", "file.ts")),
        relativePath: "src/nested/file.ts",
      });
      expect(yield* fs.readFileString(source.absolutePath)).toBe("inside\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses every non-canonical relative path form", () =>
    Effect.gen(function* () {
      const { checkout } = yield* fixture;
      const invalid = [
        "",
        "a".repeat(4097),
        "/src/nested/file.ts",
        "C:/src/nested/file.ts",
        "c:file.ts",
        "src\\nested\\file.ts",
        "src/nested/file.ts\u0000",
        "src/\nnested/file.ts",
        "src/nested/file.ts\u007f",
        "src//nested/file.ts",
        "src/nested/",
        "./src/nested/file.ts",
        "src/./nested/file.ts",
        "src/nested/..",
      ];
      for (const relativePath of invalid) {
        expect(yield* reasonOf(checkout, relativePath), relativePath).toBe("invalid-path");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses parent traversal even when it would land back inside the checkout", () =>
    Effect.gen(function* () {
      const { checkout } = yield* fixture;
      expect(yield* reasonOf(checkout, "../outside/secret.ts")).toBe("invalid-path");
      expect(yield* reasonOf(checkout, "src/../src/nested/file.ts")).toBe("invalid-path");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses Git metadata", () =>
    Effect.gen(function* () {
      const { checkout } = yield* fixture;
      expect(yield* reasonOf(checkout, ".git/config")).toBe("outside-checkout");
      expect(yield* reasonOf(checkout, ".GIT/config")).toBe("outside-checkout");
      expect(yield* reasonOf(checkout, ".git")).toBe("outside-checkout");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(!symlinksSupported)("refuses symlinked files and directories that escape", () =>
    Effect.gen(function* () {
      const { fs, paths, checkout, outside } = yield* fixture;
      yield* fs.symlink(paths.join(outside, "secret.ts"), paths.join(checkout, "src", "leak.ts"));
      yield* fs.symlink(outside, paths.join(checkout, "src", "linked"));
      yield* fs.symlink(paths.join(checkout, ".git"), paths.join(checkout, "meta"));

      expect(yield* reasonOf(checkout, "src/leak.ts")).toBe("outside-checkout");
      expect(yield* reasonOf(checkout, "src/linked/secret.ts")).toBe("outside-checkout");
      expect(yield* reasonOf(checkout, "meta/config")).toBe("outside-checkout");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(!symlinksSupported)(
    "accepts symlinks that stay inside the checkout and canonicalizes the checkout root",
    () =>
      Effect.gen(function* () {
        const { fs, paths, checkout } = yield* fixture;
        const target = yield* fs.realPath(paths.join(checkout, "src", "nested", "file.ts"));
        yield* fs.symlink(paths.join(checkout, "src", "nested"), paths.join(checkout, "alias"));
        const aliasRoot = paths.join(paths.dirname(checkout), "checkout-alias");
        yield* fs.symlink(checkout, aliasRoot);

        expect((yield* resolveOwnedSource(checkout, "alias/file.ts")).absolutePath).toBe(target);
        expect(yield* resolveOwnedSource(aliasRoot, "src/nested/file.ts")).toEqual({
          absolutePath: target,
          relativePath: "src/nested/file.ts",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reports absent files, directories and absent checkouts as missing", () =>
    Effect.gen(function* () {
      const { paths, checkout } = yield* fixture;
      expect(yield* reasonOf(checkout, "src/nested/absent.ts")).toBe("missing");
      expect(yield* reasonOf(checkout, "src/nested")).toBe("missing");
      expect(yield* reasonOf(paths.join(checkout, "gone"), "src/nested/file.ts")).toBe("missing");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(!symlinksSupported)("reports a dangling symlink as missing", () =>
    Effect.gen(function* () {
      const { fs, paths, checkout } = yield* fixture;
      yield* fs.symlink(paths.join(checkout, "src", "gone.ts"), paths.join(checkout, "dangling"));
      expect(yield* reasonOf(checkout, "dangling")).toBe("missing");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

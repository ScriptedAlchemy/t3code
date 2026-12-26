import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  prepareWorkerCache,
  removeProjectCaches,
  removeWorkerCache,
  type WorkerCacheInput,
} from "./featureWorkerCache.ts";

const projectId = ProjectId.make("project-pruning");
const revisionName = "c".repeat(64);

const base = (cacheRoot: string): WorkerCacheInput => ({
  cacheRoot,
  pluginId: "tracedecay",
  projectId,
  workerLocalId: "index",
  workspaceRoot: "/work/project",
  projectCreatedAt: "2026-12-18T00:00:00.000Z",
  workerVersion: 1,
  checkoutIds: [],
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "featureWorkerCache pruning and symlink safety",
  (it) => {
    describe("pruning", () => {
      it.effect("unlinks a revision-named symlink without touching its target", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const outside = yield* fs.makeTempDirectoryScoped();
          yield* fs.writeFileString(path.join(outside, "sentinel.txt"), "sentinel");

          const first = yield* prepareWorkerCache(base(root));
          const workerDirectory = path.dirname(first.directory);
          const linkedRevision = path.join(workerDirectory, revisionName);
          yield* fs.symlink(outside, linkedRevision);

          const second = yield* prepareWorkerCache({ ...base(root), workerVersion: 2 });

          const lstatError = yield* Effect.flip(fs.lstat(linkedRevision));
          expect(lstatError.reason._tag).toBe("NotFound");
          expect(yield* fs.readDirectory(workerDirectory)).not.toContain(revisionName);

          expect(yield* fs.readFileString(path.join(outside, "sentinel.txt"))).toBe("sentinel");
          expect(yield* fs.readDirectory(outside)).toContain("sentinel.txt");
          expect(yield* fs.exists(first.directory)).toBe(false);
          expect(yield* fs.exists(second.directory)).toBe(true);
        }),
      );

      it.effect("refuses a symlinked cache root and creates nothing in the target", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const realRoot = path.join(root, "real-cache");
          yield* fs.makeDirectory(realRoot);
          const linkedRoot = path.join(root, "linked-root");
          yield* fs.symlink(realRoot, linkedRoot);

          const error = yield* Effect.flip(prepareWorkerCache(base(linkedRoot)));
          expect(error.reason._tag).toBe("BadArgument");
          expect(yield* fs.readDirectory(realRoot)).toEqual([]);
        }),
      );

      it.effect("refuses a symlinked path component inside the cache root", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const outside = yield* fs.makeTempDirectoryScoped();

          const first = yield* prepareWorkerCache(base(root));
          // The first component below cacheRoot is the encoded `plugin` directory.
          const pluginDirectory = path.join(root, "plugin");
          const movedAside = path.join(root, "plugin.moved-aside");
          yield* fs.rename(pluginDirectory, movedAside);
          yield* fs.symlink(outside, pluginDirectory);

          const error = yield* Effect.flip(prepareWorkerCache({ ...base(root), workerVersion: 2 }));
          expect(error.reason._tag).toBe("BadArgument");
          expect(yield* fs.readDirectory(outside)).toEqual([]);
          // The refused prepare never reaches pruning, so the moved-aside identity tree is intact.
          const movedRevision = path.join(
            movedAside,
            path.relative(pluginDirectory, first.directory),
          );
          yield* fs.remove(pluginDirectory);
          yield* fs.symlink(movedAside, pluginDirectory);
          yield* removeWorkerCache(root, first);
          yield* removeProjectCaches(base(root));
          expect(yield* fs.exists(movedRevision)).toBe(true);
        }),
      );

      it.effect("runs identical prepares concurrently and keeps one revision entry", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const input = base(root);

          const caches = yield* Effect.all([prepareWorkerCache(input), prepareWorkerCache(input)], {
            concurrency: "unbounded",
          });

          expect(caches[0]).toEqual(caches[1]);
          expect(caches[0].revision).toMatch(/^[a-f0-9]{64}$/);
          const workerDirectory = path.dirname(caches[0].directory);
          expect(yield* fs.readDirectory(workerDirectory)).toEqual([caches[0].revision]);
        }),
      );

      it.effect("prunes an old revision while a file in it stays open", (context) =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return context.skip();

          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const first = yield* prepareWorkerCache(base(root));
          const openFile = path.join(first.directory, "open.txt");
          yield* fs.writeFileString(openFile, "held-open");

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* fs.open(openFile, { flag: "r" });
              const second = yield* prepareWorkerCache({ ...base(root), workerVersion: 2 });
              expect(second.revision).not.toBe(first.revision);
              expect(yield* fs.exists(first.directory)).toBe(false);
              expect(yield* fs.exists(second.directory)).toBe(true);
            }),
          );
        }),
      );
    });
  },
);

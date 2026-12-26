import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";

import {
  prepareWorkerCache,
  removeProjectCaches,
  removeWorkerCache,
  type WorkerCacheInput,
} from "./featureWorkerCache.ts";

const projectId = ProjectId.make("project-cache");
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

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))("featureWorkerCache", (it) => {
  describe("prepareWorkerCache", () => {
    it.effect("returns the same private directory and keeps its contents across calls", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const cacheRoot = path.join(root, "cache");

        const first = yield* prepareWorkerCache(base(cacheRoot));
        expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
        expect(first.retention).toBe("derived");
        expect(path.basename(first.directory)).toBe(first.revision);
        expect(first.directory.startsWith(cacheRoot + path.sep)).toBe(true);
        yield* fs.writeFileString(path.join(first.directory, "index.db"), "native");

        const second = yield* prepareWorkerCache(base(cacheRoot));
        expect(second).toEqual(first);
        expect(yield* fs.readFileString(path.join(second.directory, "index.db"))).toBe("native");

        const digest = yield* Digest.Digest;
        expect(first.revision).toBe(
          yield* digest.digestHex(
            Digest.sha256,
            new TextEncoder().encode('["/work/project","2026-12-18T00:00:00.000Z",1]'),
          ),
        );

        if (!(yield* HostProcess.isWindows)) {
          let current = second.directory;
          while (current.length >= cacheRoot.length) {
            expect(((yield* fs.stat(current)).mode & 0o777).toString(8)).toBe("700");
            current = path.dirname(current);
          }
        }
      }),
    );

    it.effect.each([
      ["workspace root", { workspaceRoot: "/work/moved" }],
      ["creation time", { projectCreatedAt: "2026-12-19T00:00:00.000Z" }],
      ["worker version", { workerVersion: 2 }],
      ["physical checkout", { checkoutIds: ["replacement"] }],
    ] as const)("prunes the previous revision when the %s changes", ([, change]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const old = yield* prepareWorkerCache(base(root));
        yield* fs.writeFileString(path.join(old.directory, "index.db"), "stale");

        const next = yield* prepareWorkerCache({ ...base(root), ...change });

        expect(next.revision).not.toBe(old.revision);
        expect(path.dirname(next.directory)).toBe(path.dirname(old.directory));
        expect(yield* fs.exists(old.directory)).toBe(false);
        expect(yield* fs.readDirectory(path.dirname(next.directory))).toEqual([next.revision]);
      }),
    );

    it.effect("keeps sibling entries that are not revisions", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const old = yield* prepareWorkerCache(base(root));
        const workerDirectory = path.dirname(old.directory);
        const kept = ["notes", "A".repeat(64), "a".repeat(63), `${"b".repeat(64)}.tmp`];
        for (const name of kept) yield* fs.makeDirectory(path.join(workerDirectory, name));
        yield* fs.writeFileString(path.join(workerDirectory, "lock"), "");

        const next = yield* prepareWorkerCache({ ...base(root), workerVersion: 2 });

        expect((yield* fs.readDirectory(workerDirectory)).toSorted()).toEqual(
          [...kept, "lock", next.revision].toSorted(),
        );
      }),
    );

    it.effect("separates workers, projects and plugins", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const caches = yield* Effect.all([
          prepareWorkerCache(base(root)),
          prepareWorkerCache({ ...base(root), workerLocalId: "search" }),
          prepareWorkerCache({ ...base(root), projectId: ProjectId.make("project-other") }),
          prepareWorkerCache({ ...base(root), pluginId: "other" }),
        ]);
        expect(new Set(caches.map((cache) => cache.directory)).size).toBe(4);
        for (const cache of caches) expect(yield* fs.exists(cache.directory)).toBe(true);
      }),
    );

    it.effect("refuses a non-integer worker version", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const error = yield* Effect.flip(prepareWorkerCache({ ...base(root), workerVersion: 1.5 }));
        expect(error.reason._tag).toBe("BadArgument");
      }),
    );
  });

  describe("removal", () => {
    it.effect("removes one revision and tolerates repeated removal", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const cache = yield* prepareWorkerCache(base(root));
        const other = yield* prepareWorkerCache({ ...base(root), workerLocalId: "search" });
        yield* fs.writeFileString(path.join(cache.directory, "index.db"), "native");

        yield* removeWorkerCache(root, cache);
        yield* removeWorkerCache(root, cache);

        expect(yield* fs.exists(cache.directory)).toBe(false);
        expect(yield* fs.exists(other.directory)).toBe(true);
      }),
    );

    it.effect("removes every worker cache of one project and tolerates repeated removal", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const index = yield* prepareWorkerCache(base(root));
        const search = yield* prepareWorkerCache({ ...base(root), workerLocalId: "search" });
        const otherProject = yield* prepareWorkerCache({
          ...base(root),
          projectId: ProjectId.make("project-other"),
        });
        const otherPlugin = yield* prepareWorkerCache({ ...base(root), pluginId: "other" });
        const target = { cacheRoot: root, pluginId: "tracedecay", projectId };

        yield* removeProjectCaches(target);
        yield* removeProjectCaches(target);

        expect(yield* fs.exists(index.directory)).toBe(false);
        expect(yield* fs.exists(search.directory)).toBe(false);
        expect(yield* fs.exists(otherProject.directory)).toBe(true);
        expect(yield* fs.exists(otherPlugin.directory)).toBe(true);
      }),
    );

    it.effect("preserves a longer project ID that shares complete encoded path components", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const prefix = ProjectId.make("p".repeat(125));
        const target = { ...base(root), projectId: prefix };
        const first = yield* prepareWorkerCache(target);
        const second = yield* prepareWorkerCache({
          ...target,
          projectId: ProjectId.make(prefix + "-other"),
        });
        yield* removeProjectCaches(target);
        expect(yield* fs.exists(first.directory)).toBe(false);
        expect(yield* fs.exists(second.directory)).toBe(true);
      }),
    );

    it.effect("succeeds when the cache root was never created", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const missing = path.join(root, "missing");
        yield* removeProjectCaches({ cacheRoot: missing, pluginId: "tracedecay", projectId });
        yield* removeWorkerCache(missing, {
          directory: path.join(missing, "a".repeat(64)),
          revision: "a".repeat(64),
          retention: "derived",
        });
        expect(yield* fs.exists(missing)).toBe(false);
      }),
    );
  });
});

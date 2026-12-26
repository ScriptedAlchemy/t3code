// oxlint-disable effecttsgo/node-builtin-import -- Effect's FileSystem cannot take a macOS directory lock.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export const workerStagingRootName = "t3-project-worker-staging";
const stagePrefix = "t3-project-worker-";
const partialPrefix = "partial-";
const KEPT_UNUSED_LIMIT = Duration.days(14);
const ownerFileName = ".t3-stage-owner.json";
const OwnerMarker = Schema.fromJsonString(
  Schema.Struct({ pid: Schema.Int.check(Schema.isGreaterThan(0)) }),
);
const decodeOwner = Schema.decodeUnknownOption(OwnerMarker);
const encodeOwner = Schema.encodeEffect(OwnerMarker);
const unavailable = () => new FeatureResourceError({ code: "unavailable" });

export const TemporaryDirectory = Context.Reference<string>(
  "t3/plugins/FeatureWorkerStaging/TemporaryDirectory",
  {
    defaultValue: NodeOS.tmpdir,
  },
);

/**
 * Where macOS servers keep stages between runs. Not the temporary directory: macOS deletes files
 * there after three idle days, and refreshing a native file's times makes macOS scan it again.
 */
export const KeptDirectory = Context.Reference<string | undefined>(
  "t3/plugins/FeatureWorkerStaging/KeptDirectory",
  { defaultValue: () => undefined },
);

const ownerGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
  }
};

const privateRoot = Effect.fn("FeatureWorkerStaging.privateRoot")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const uid = yield* HostProcess.UserId;
  const windows = yield* HostProcess.isWindows;
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  const info = yield* fs.lstat(root);
  // Linux can inherit setgid from the parent even when mkdir requests 0700.
  const mode = info.mode & 0o7777;
  if (
    info.type !== "Directory" ||
    (!windows && ((mode !== 0o700 && mode !== 0o2700) || Option.getOrUndefined(info.uid) !== uid))
  ) {
    return yield* unavailable();
  }
});

export const stageDirectory = Effect.fn("FeatureWorkerStaging.stageDirectory")(
  function* (): Effect.fn.Return<
    string,
    FeatureResourceError | PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path | Scope.Scope
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pid = yield* HostProcess.ProcessId;
    const root = path.join(yield* TemporaryDirectory, workerStagingRootName);
    yield* privateRoot(root);
    const names = yield* fs.readDirectory(root);
    for (const name of names) {
      if (!name.startsWith(stagePrefix)) continue;
      yield* Effect.gen(function* () {
        const stage = path.join(root, name);
        if ((yield* fs.lstat(stage)).type !== "Directory") return;
        const marker = path.join(stage, ownerFileName);
        const info = yield* fs.lstat(marker);
        if (info.type !== "File" || info.size > 64n) return;
        const owner = decodeOwner(yield* fs.readFileString(marker));
        if (Option.isSome(owner) && owner.value.pid !== pid && ownerGone(owner.value.pid)) {
          yield* fs.remove(stage, { recursive: true, force: true });
        }
      }).pipe(Effect.ignore);
    }

    const stage = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: stagePrefix });
    const marker = yield* encodeOwner({ pid }).pipe(
      Effect.tapError((error) =>
        Effect.logDebug("Invalid worker stage owner", { issue: error.issue._tag }),
      ),
      Effect.mapError(() => new FeatureResourceError({ code: "internal" })),
    );
    yield* fs.writeFileString(path.join(stage, ownerFileName), marker, {
      flag: "wx",
      mode: 0o600,
    });
    return stage;
  },
);

const DARWIN_SHARED_LOCK = 0x10;
const DARWIN_EXCLUSIVE_LOCK = 0x20;

/**
 * Locks a real directory until the scope closes. The kernel releases the lock if this process dies,
 * so a crash never leaves a kept stage marked as used.
 */
const lockDirectory = (directory: string, lock: number) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
        const fd = NodeFS.openSync(
          directory,
          O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | lock,
        );
        try {
          // It may have been moved away between the open and the lock.
          const held = NodeFS.fstatSync(fd, { bigint: true });
          const named = NodeFS.lstatSync(directory, { bigint: true });
          if (held.ino !== named.ino || held.dev !== named.dev) throw unavailable();
          return fd;
        } catch (cause) {
          NodeFS.closeSync(fd);
          throw cause;
        }
      },
      catch: unavailable,
    }),
    (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
  );

/** Deletes a kept or partial stage unless some server has it locked. */
const discard = Effect.fn("FeatureWorkerStaging.discard")(
  function* (root: string, name: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(root, name);
    yield* lockDirectory(directory, DARWIN_EXCLUSIVE_LOCK);
    let doomed = directory;
    if (!name.startsWith(partialPrefix)) {
      // A half-deleted stage must never have a loadable name.
      doomed = yield* fs.makeTempDirectory({ directory: root, prefix: partialPrefix });
      yield* fs.rename(directory, doomed);
    }
    yield* fs.remove(doomed, { recursive: true, force: true });
  },
  Effect.scoped,
  Effect.ignore(),
);

/** Removes what crashed writes and uninstalled plugins left behind. */
export const removeUnusedStages = Effect.fn("FeatureWorkerStaging.removeUnusedStages")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(root))) return;
  yield* privateRoot(root);
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  for (const name of yield* fs.readDirectory(root)) {
    const used = Option.getOrUndefined((yield* fs.stat(path.join(root, name))).mtime)?.getTime();
    if (
      name.startsWith(partialPrefix) ||
      (used !== undefined && now - used > Duration.toMillis(KEPT_UNUSED_LIMIT))
    ) {
      yield* discard(root, name);
    }
  }
}, Effect.ignore());

/**
 * A stage that outlives this process, for resources macOS scans on their first load from a path.
 * `key` identifies the exact contents, and `slot` whose older contents this replaces. The returned
 * directory was verified, or written, by this call. Any failure means: use `stageDirectory`.
 */
export const keptStage = Effect.fn("FeatureWorkerStaging.keptStage")(function* <E, R>(input: {
  readonly root: string;
  readonly slot: string;
  readonly key: string;
  readonly verify: (stage: string) => Effect.Effect<void, E, R>;
  readonly write: (stage: string) => Effect.Effect<void, E, R>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  yield* privateRoot(input.root);
  const root = yield* fs.realPath(input.root);
  const current = `${input.slot}-${input.key}`;
  const stage = path.join(root, current);
  // Holds the shared lock for the caller only when `use` succeeds.
  const leased = Effect.fnUntraced(function* <A, E2, R2>(use: Effect.Effect<A, E2, R2>) {
    const lease = yield* Scope.fork(scope);
    return yield* use.pipe(
      Scope.provide(lease),
      Effect.onError((cause) => Scope.close(lease, Exit.failCause(cause))),
    );
  });

  for (const name of yield* fs.readDirectory(root)) {
    if (name.startsWith(`${input.slot}-`) && name !== current) yield* discard(root, name);
  }

  const adopt = leased(
    Effect.gen(function* () {
      yield* lockDirectory(stage, DARWIN_SHARED_LOCK);
      yield* input.verify(stage);
      // Only the directory's times: changing the native file's would cost another scan.
      const now = DateTime.toDate(yield* DateTime.now);
      yield* fs.utimes(stage, now, now);
    }),
  );
  const create = Effect.acquireUseRelease(
    // An altered stage that another server still has locked stays, so nothing can take its name.
    Effect.filterOrFail(fs.exists(stage), (taken) => !taken, unavailable).pipe(
      Effect.andThen(fs.makeTempDirectory({ directory: root, prefix: partialPrefix })),
    ),
    (partial) =>
      leased(
        Effect.gen(function* () {
          yield* lockDirectory(partial, DARWIN_SHARED_LOCK);
          yield* input.write(partial);
          yield* fs.rename(partial, stage);
        }),
      ),
    (partial) => fs.remove(partial, { recursive: true, force: true }).pipe(Effect.ignore),
  );
  yield* Effect.firstSuccessOf([
    adopt,
    discard(root, current).pipe(Effect.andThen(create)),
    // Another server may have finished the same stage first.
    adopt,
  ]);
  return stage;
});

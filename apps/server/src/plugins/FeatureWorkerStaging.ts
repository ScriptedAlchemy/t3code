// oxlint-disable effecttsgo/node-builtin-import -- Effect's FileSystem cannot take a macOS directory lock.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export const workerStagingRootName = "t3-project-worker-staging";
const stagePrefix = "t3-project-worker-";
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

const DARWIN_EXCLUSIVE_LOCK = 0x20;

/** Fails if another process holds the lock. The kernel releases it if this process dies. */
const lockDirectory = (directory: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
        return NodeFS.openSync(
          directory,
          O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | DARWIN_EXCLUSIVE_LOCK,
        );
      },
      catch: unavailable,
    }),
    (fd) => Effect.sync(() => NodeFS.closeSync(fd)),
  );

/** Leaves the directory itself, so a lock on it always guards the path that others open. */
const empty = Effect.fn("FeatureWorkerStaging.empty")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const name of yield* fs.readDirectory(directory)) {
    yield* fs.remove(path.join(directory, name), { recursive: true, force: true });
  }
});

/** Empties the stages that uninstalled plugins left behind. */
export const emptyUnusedStages = Effect.fn("FeatureWorkerStaging.emptyUnusedStages")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(root))) return;
  yield* privateRoot(root);
  const oldest = DateTime.toEpochMillis(yield* DateTime.now) - Duration.toMillis(KEPT_UNUSED_LIMIT);
  for (const name of yield* fs.readDirectory(root)) {
    const stage = path.join(root, name);
    const used = Option.getOrUndefined((yield* fs.stat(stage)).mtime)?.getTime() ?? oldest;
    if (used >= oldest) continue;
    yield* lockDirectory(stage).pipe(Effect.andThen(empty(stage)), Effect.scoped, Effect.ignore());
  }
}, Effect.ignore());

/**
 * A stage that outlives this process. One server at a time owns it, until the scope closes, and
 * verifies or rewrites it before use. On any failure the caller falls back to `stageDirectory`.
 */
export const keptStage = Effect.fn("FeatureWorkerStaging.keptStage")(function* <E, R>(input: {
  readonly root: string;
  readonly name: string;
  readonly verify: (stage: string) => Effect.Effect<void, E, R>;
  readonly write: (stage: string) => Effect.Effect<void, E, R>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* privateRoot(input.root);
  const stage = path.join(yield* fs.realPath(input.root), input.name);
  yield* fs.makeDirectory(stage, { recursive: true, mode: 0o700 });
  yield* lockDirectory(stage);
  yield* input.verify(stage).pipe(
    Effect.catch(() =>
      empty(stage).pipe(
        Effect.andThen(input.write(stage)),
        Effect.onError(() => empty(stage).pipe(Effect.ignore)),
      ),
    ),
  );
  const now = DateTime.toDate(yield* DateTime.now);
  yield* fs.utimes(stage, now, now);
  return stage;
});

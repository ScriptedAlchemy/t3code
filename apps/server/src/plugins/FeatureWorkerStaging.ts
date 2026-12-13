import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export const workerStagingRootName = "t3-project-worker-staging";
const stagePrefix = "t3-project-worker-";
const ownerFileName = ".t3-stage-owner.json";

const OwnerMarker = Schema.Struct({ pid: Schema.Int });
const decodeMarker = Schema.decodeUnknownOption(Schema.fromJsonString(OwnerMarker));
const encodeMarker = Schema.encodeEffect(Schema.fromJsonString(OwnerMarker));

const ownerGone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
  }
};

export interface WorkerStaging {
  readonly stageDirectory: Effect.Effect<
    string,
    PlatformError.PlatformError | FeatureResourceError,
    Scope.Scope
  >;
}

export const makeWorkerStaging = Effect.fn("FeatureWorkerStaging.make")(function* (
  input: { readonly root?: string; readonly ownerPid?: number } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ownerPid = input.ownerPid ?? process.pid;
  const currentUser = yield* HostProcess.UserId;
  const root =
    input.root ?? path.join(yield* HostProcess.TemporaryDirectory, workerStagingRootName);

  const reclaimAbandoned = Effect.fn("FeatureWorkerStaging.reclaimAbandoned")(function* (
    directory: string,
  ) {
    const names = yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    yield* Effect.forEach(
      names.filter((name) => name.startsWith(stagePrefix)),
      (name) =>
        Effect.gen(function* () {
          const stage = path.join(directory, name);
          if ((yield* fs.lstat(stage)).type !== "Directory") return;
          const marker = decodeMarker(yield* fs.readFileString(path.join(stage, ownerFileName)));
          if (Option.isNone(marker)) return;
          const { pid } = marker.value;
          if (pid <= 0 || pid === ownerPid || !ownerGone(pid)) return;
          yield* fs.remove(stage, { recursive: true, force: true });
        }).pipe(Effect.ignore),
      { discard: true },
    );
  });

  const ownedRoot = Effect.fn("FeatureWorkerStaging.ownedRoot")(
    function* (directory: string) {
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      const info = yield* fs.lstat(directory);
      if (info.type !== "Directory") return false;
      const uid = Option.getOrUndefined(info.uid);
      if (currentUser !== undefined && uid !== currentUser) return false;
      if ((info.mode & 0o077) !== 0) return false;
      return true;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  const stageDirectory: WorkerStaging["stageDirectory"] = Effect.gen(function* () {
    if (yield* HostProcess.isWindows)
      return yield* fs.makeTempDirectoryScoped({ prefix: stagePrefix });
    if (!(yield* ownedRoot(root))) return yield* new FeatureResourceError({ code: "unavailable" });
    yield* reclaimAbandoned(root);
    const stage = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: stagePrefix });
    const contents = yield* encodeMarker({ pid: ownerPid }).pipe(Effect.orDie);
    yield* fs.writeFileString(path.join(stage, ownerFileName), contents, {
      flag: "wx",
      mode: 0o600,
    });
    return stage;
  });
  return { stageDirectory } satisfies WorkerStaging;
});

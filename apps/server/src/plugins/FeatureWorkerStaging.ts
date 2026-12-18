import * as NodeOS from "node:os";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const workerStagingRootName = "t3-project-worker-staging";
const stagePrefix = "t3-project-worker-";
const ownerFileName = ".t3-stage-owner.json";
const OwnerMarker = Schema.fromJsonString(
  Schema.Struct({ pid: Schema.Int.check(Schema.isGreaterThan(0)) }),
);
const decodeOwner = Schema.decodeUnknownOption(OwnerMarker);
const encodeOwner = Schema.encodeEffect(OwnerMarker);

const ownerGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
  }
};

export const stageDirectory = Effect.fn("FeatureWorkerStaging.stageDirectory")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pid = yield* HostProcess.ProcessId;
  const uid = yield* HostProcess.UserId;
  const windows = yield* HostProcess.isWindows;
  const root = path.join(NodeOS.tmpdir(), workerStagingRootName);
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  const info = yield* fs.lstat(root);
  if (
    info.type !== "Directory" ||
    (!windows && ((info.mode & 0o7777) !== 0o700 || Option.getOrUndefined(info.uid) !== uid))
  ) {
    return yield* new FeatureResourceError({ code: "unavailable" });
  }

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
      Effect.logDebug("Cannot encode the stage owner", { issue: error.issue._tag }),
    ),
    Effect.mapError(() => new FeatureResourceError({ code: "internal" })),
  );
  yield* fs.writeFileString(path.join(stage, ownerFileName), marker, {
    flag: "wx",
    mode: 0o600,
  });
  return stage;
});

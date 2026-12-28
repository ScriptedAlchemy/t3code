import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { currentFeatureSdkTarget } from "./feature-sdk-target.ts";

export const sdkBuildTarget = Effect.gen(function* () {
  return currentFeatureSdkTarget({
    platform: yield* HostProcess.Platform,
    arch: yield* HostProcess.Architecture,
  });
});

class SdkTreeError extends Schema.TaggedError<SdkTreeError>()("SdkTreeError", {
  message: Schema.String,
}) {}

interface SdkEntry {
  readonly relative: string;
  readonly info: FileSystem.File.Info;
}

export const inspectSdkTree = Effect.fn("FeatureSdk.inspectTree")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* fs.lstat(root)).type !== "Directory")
    return yield* new SdkTreeError({ message: "Expected an SDK directory: " + root });
  const directory = yield* fs.realPath(root);
  const entries: SdkEntry[] = [];
  const pending = [""];
  while (pending.length > 0) {
    const relative = pending.pop()!;
    const file = path.join(directory, relative);
    if (relative) {
      const info = yield* fs.lstat(file);
      entries.push({ relative, info });
      if (info.type === "SymbolicLink") {
        const target = yield* fs.readLink(file);
        const resolved = path.resolve(path.dirname(file), target);
        if (
          path.isAbsolute(target) ||
          !resolved.startsWith(directory + path.sep) ||
          !(yield* fs.realPath(file)).startsWith(directory + path.sep)
        ) {
          return yield* new SdkTreeError({ message: "SDK link leaves its directory: " + relative });
        }
      } else if (info.type !== "Directory" && info.type !== "File") {
        return yield* new SdkTreeError({ message: "Invalid SDK entry: " + relative });
      }
      if (info.type !== "Directory") continue;
    }
    const children = (yield* fs.readDirectory(file)).toSorted().toReversed();
    pending.push(...children.map((child) => (relative ? relative + "/" + child : child)));
  }
  return entries;
});

import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../vcs/VcsProcess.ts";

const encodeFile = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ path: Schema.String, text: Schema.String })),
);
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const invalid = () => new FeatureGenerationError({ code: "invalid-input", retryable: false });

/** Run only Git plumbing on the host. Pin HEAD once so every requested file has the same revision.
 * Reading blobs by id avoids checkout symlinks, untracked files, filters, hooks and external diffs.
 */
export const readFiles = Effect.fn("GenerationWorkspace.readFiles")(function* (
  vcs: VcsProcess.VcsProcess["Service"],
  cwd: string,
  files: ReadonlyArray<string>,
  current: () => Effect.Effect<void, FeatureGenerationError>,
) {
  const run = (args: string[], maxOutputBytes: number) =>
    current().pipe(
      Effect.andThen(
        vcs
          .run({
            operation: "GenerationWorkspace.readFiles",
            command: "git",
            args: ["--no-pager", "--no-replace-objects", "--literal-pathspecs", ...args],
            cwd,
            env: { GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
            maxOutputBytes,
            timeoutMs: 5000,
          })
          .pipe(Effect.mapError(invalid)),
      ),
    );
  const head = (yield* run(["rev-parse", "--verify", "HEAD^{commit}"], 128)).stdout.trim();
  if (!objectId.test(head)) return yield* invalid();
  const lines: string[] = [];
  for (const path of files) {
    if (
      path.includes("\\") ||
      path.includes(":") ||
      Array.from(path).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
      path
        .split("/")
        .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
    )
      return yield* invalid();
    const entry = yield* run(
      ["ls-tree", "--format=%(objectmode) %(objecttype) %(objectname)", head, "--", path],
      128,
    );
    const [mode, type, id] = entry.stdout.trim().split(" ");
    if ((mode !== "100644" && mode !== "100755") || type !== "blob" || !id || !objectId.test(id))
      return yield* invalid();
    const blob = yield* run(["cat-file", "blob", id], 16_384);
    if (blob.stdoutTruncated || blob.stdoutInvalidUtf8 || blob.stdout.includes("\0"))
      return yield* invalid();
    lines.push(yield* encodeFile({ path, text: blob.stdout }).pipe(Effect.mapError(invalid)));
  }
  return "\n\nRequested committed workspace files (JSON lines):\n" + lines.join("\n");
});

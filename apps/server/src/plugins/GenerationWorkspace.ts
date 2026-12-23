import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as VcsProcess from "../vcs/VcsProcess.ts";

const maxFileBytes = 16_384;

const encodeFile = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ path: Schema.String, text: Schema.String })),
);
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const invalid = () => new FeatureGenerationError({ code: "invalid-input", retryable: false });

const isPlainRelativePath = (path: string) =>
  !path.includes("\\") &&
  !path.includes(":") &&
  !Array.from(path).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
  path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

export const readFiles = Effect.fn("GenerationWorkspace.readFiles")(function* (
  vcs: VcsProcess.VcsProcess["Service"],
  cwd: string,
  files: ReadonlyArray<string>,
  current: () => Effect.Effect<void, FeatureGenerationError>,
  checkout?: { readonly gitDirectory: string; readonly root: string },
) {
  if (!files.every(isPlainRelativePath)) return yield* invalid();
  const git = (args: ReadonlyArray<string>, maxOutputBytes: number) =>
    current().pipe(
      Effect.andThen(
        vcs
          .run({
            operation: "GenerationWorkspace.readFiles",
            command: "git",
            args: [
              "--no-pager",
              "--no-replace-objects",
              "--literal-pathspecs",
              // An explicit Git directory alone makes Git treat cwd as the top of the worktree.
              ...(checkout
                ? ["--git-dir", checkout.gitDirectory, "--work-tree", checkout.root]
                : []),
              ...args,
            ],
            cwd,
            env: { GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
            maxOutputBytes,
            timeoutMs: 5_000,
          })
          .pipe(Effect.mapError(invalid)),
      ),
    );
  const head = (yield* git(["rev-parse", "--verify", "HEAD^{commit}"], 128)).stdout.trim();
  if (!objectId.test(head)) return yield* invalid();
  const lines: string[] = [];
  for (const path of files) {
    // "<mode> <type> <object>\t<path>"; anything but one ordinary blob entry is refused.
    const entries = (yield* git(["ls-tree", head, "--", path], 1_024)).stdout.trim().split("\n");
    const [mode, type, id] = entries[0]?.split("\t")[0]?.split(" ") ?? [];
    if (
      entries.length !== 1 ||
      (mode !== "100644" && mode !== "100755") ||
      type !== "blob" ||
      id === undefined ||
      !objectId.test(id)
    )
      return yield* invalid();
    const blob = yield* git(["cat-file", "blob", id], maxFileBytes);
    if (blob.stdoutTruncated || blob.stdoutInvalidUtf8 || blob.stdout.includes("\0"))
      return yield* invalid();
    lines.push(yield* encodeFile({ path, text: blob.stdout }).pipe(Effect.mapError(invalid)));
  }
  return "\n\nRequested committed workspace files (JSON lines):\n" + lines.join("\n");
});

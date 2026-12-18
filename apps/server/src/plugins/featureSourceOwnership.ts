import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class FeatureSourceOwnershipError extends Schema.TaggedError<FeatureSourceOwnershipError>()(
  "FeatureSourceOwnershipError",
  { reason: Schema.Literals(["invalid-path", "outside-checkout", "missing"]) },
) {}

export interface OwnedSource {
  readonly absolutePath: string;
  readonly relativePath: string;
}

const MAX_RELATIVE_PATH_LENGTH = 4096;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const DRIVE_PREFIX = /^[A-Za-z]:/u;

const invalidPath = () => new FeatureSourceOwnershipError({ reason: "invalid-path" });
const outsideCheckout = () => new FeatureSourceOwnershipError({ reason: "outside-checkout" });
const missing = () => new FeatureSourceOwnershipError({ reason: "missing" });

/** Accepts only canonical repository-relative paths, so the returned path equals the cited one. */
const parseRelativePath = (relativePath: string): ReadonlyArray<string> | undefined => {
  if (relativePath.length === 0 || relativePath.length > MAX_RELATIVE_PATH_LENGTH) return undefined;
  if (CONTROL_CHARACTER.test(relativePath)) return undefined;
  if (relativePath.includes("\\") || DRIVE_PREFIX.test(relativePath)) return undefined;
  if (relativePath.startsWith("/")) return undefined;
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return undefined;
  return segments;
};

const isGitMetadata = (segment: string | undefined) => segment?.toLowerCase() === ".git";

/**
 * Resolves a worker-cited path inside the checkout that served the query.
 * Both the checkout and the file are canonicalized, so symlinks that lead to a
 * sibling worktree, the main checkout, or anywhere else are refused.
 */
export const resolveOwnedSource = Effect.fn("FeatureSourceOwnership.resolveOwnedSource")(function* (
  checkoutRoot: string,
  relativePath: string,
) {
  const segments = parseRelativePath(relativePath);
  if (segments === undefined) return yield* invalidPath();
  if (isGitMetadata(segments[0])) return yield* outsideCheckout();

  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  if (!paths.isAbsolute(checkoutRoot)) return yield* invalidPath();

  const realRoot = yield* fs.realPath(checkoutRoot).pipe(Effect.mapError(missing));
  const realFile = yield* fs
    .realPath(paths.join(realRoot, ...segments))
    .pipe(Effect.mapError(missing));

  const fromRoot = paths.relative(realRoot, realFile);
  const inside =
    fromRoot !== "" &&
    fromRoot !== ".." &&
    !fromRoot.startsWith(`..${paths.sep}`) &&
    !paths.isAbsolute(fromRoot);
  if (!inside || isGitMetadata(fromRoot.split(paths.sep)[0])) return yield* outsideCheckout();

  const info = yield* fs.stat(realFile).pipe(Effect.mapError(missing));
  if (info.type !== "File") return yield* missing();

  return { absolutePath: realFile, relativePath } satisfies OwnedSource;
});

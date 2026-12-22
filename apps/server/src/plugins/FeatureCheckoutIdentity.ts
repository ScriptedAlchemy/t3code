import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Checkout identity needs bigint device and inode numbers.
import * as NodeFSP from "node:fs/promises";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeCheckoutOwnership } from "./checkoutOwnership.ts";

export interface CheckoutIdentity {
  readonly path: string;
  readonly root: string;
  readonly key: string;
}

export class FeatureCheckoutIdentityError extends Schema.TaggedError<FeatureCheckoutIdentityError>()(
  "FeatureCheckoutIdentityError",
  { reason: Schema.Literals(["unavailable", "changed"]) },
) {}

export class FeatureCheckoutIdentity extends Context.Service<
  FeatureCheckoutIdentity,
  {
    readonly capture: (
      path: string,
    ) => Effect.Effect<CheckoutIdentity, FeatureCheckoutIdentityError>;
    readonly verify: (
      identity: CheckoutIdentity,
    ) => Effect.Effect<void, FeatureCheckoutIdentityError>;
  }
>()("t3/plugins/FeatureCheckoutIdentity") {}

const unavailable = () => new FeatureCheckoutIdentityError({ reason: "unavailable" });
const changed = () => new FeatureCheckoutIdentityError({ reason: "changed" });

const realPath = (path: string) =>
  Effect.tryPromise({ try: () => NodeFSP.realpath(path), catch: unavailable });

const directory = Effect.fn("FeatureCheckoutIdentity.directory")(function* (path: string) {
  const canonical = yield* realPath(path);
  const stat = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(canonical, { bigint: true }),
    catch: unavailable,
  });
  if (!stat.isDirectory()) return yield* unavailable();
  return { path: canonical, device: stat.dev.toString(), inode: stat.ino.toString() };
});

const make = Effect.gen(function* () {
  const git = yield* VcsProcess.VcsProcess;
  const paths = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const ownership = yield* makeCheckoutOwnership;

  const capture = Effect.fn("FeatureCheckoutIdentity.capture")(function* (path: string) {
    if (!paths.isAbsolute(path)) return yield* unavailable();
    const root = yield* directory(path);
    // Workers require a Git checkout, so a non-Git workspace is unavailable.
    const result = yield* git
      .run({
        operation: "FeatureCheckoutIdentity.capture",
        command: "git",
        cwd: root.path,
        spawnCwd,
        args: [
          "--no-optional-locks",
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "-C",
          root.path,
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-common-dir",
          "--absolute-git-dir",
        ],
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
          GIT_NO_LAZY_FETCH: "1",
        },
        timeoutMs: 5_000,
        maxOutputBytes: 16_384,
        outputMode: "error",
      })
      .pipe(Effect.mapError(unavailable));

    const [top, common, gitDirectory, ...extra] = result.stdout.replace(/\n$/u, "").split("\n");
    if (
      !top ||
      !common ||
      !gitDirectory ||
      extra.length !== 0 ||
      result.stdoutInvalidUtf8 ||
      !paths.isAbsolute(top) ||
      !paths.isAbsolute(common) ||
      !paths.isAbsolute(gitDirectory) ||
      (yield* realPath(top)) !== root.path
    ) {
      return yield* unavailable();
    }

    const gitDir = yield* directory(gitDirectory);
    const commonDir = yield* directory(common);
    yield* Effect.all({
      root: ownership.directory(root.path),
      common: ownership.directory(commonDir.path),
      gitDirectory: ownership.directory(gitDir.path),
    }).pipe(Effect.flatMap(ownership.requireOwnRepository), Effect.mapError(unavailable));
    const key = [root, gitDir, commonDir]
      .flatMap(({ path, device, inode }) => [path, device, inode])
      .join("\0");
    return { path, root: root.path, key };
  });

  const verify = Effect.fn("FeatureCheckoutIdentity.verify")(function* (
    identity: CheckoutIdentity,
  ) {
    const current = yield* capture(identity.path).pipe(Effect.mapError(changed));
    if (current.key !== identity.key) return yield* changed();
  });

  return FeatureCheckoutIdentity.of({ capture, verify });
});

export const layer = Layer.effect(FeatureCheckoutIdentity, make);

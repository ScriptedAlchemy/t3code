import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Checkout identity needs bigint device and inode numbers.
import * as NodeFSP from "node:fs/promises";

import * as CheckoutOwnership from "./checkoutOwnership.ts";

export interface CheckoutIdentity {
  readonly path: string;
  readonly root: string;
  readonly key: string;
}

export class FeatureCheckoutIdentityError extends Schema.TaggedError<FeatureCheckoutIdentityError>()(
  "FeatureCheckoutIdentityError",
  { reason: Schema.Literals(["unavailable", "unproven-checkout", "changed"]) },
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
  const paths = yield* Path.Path;
  const ownership = yield* CheckoutOwnership.CheckoutOwnership;

  const capture = Effect.fn("FeatureCheckoutIdentity.capture")(function* (path: string) {
    if (!paths.isAbsolute(path)) return yield* unavailable();
    // Workers require a Git checkout, so a non-Git workspace is unavailable.
    const checkout = yield* ownership
      .resolveOwnCheckout(paths.resolve(path), "identity")
      .pipe(Effect.mapError(({ reason }) => new FeatureCheckoutIdentityError({ reason })));
    const root = yield* directory(checkout.root.path);
    const gitDir = yield* directory(checkout.gitDirectory.path);
    const commonDir =
      checkout.common.path === checkout.gitDirectory.path
        ? gitDir
        : yield* directory(checkout.common.path);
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

export const layer = Layer.effect(FeatureCheckoutIdentity, make).pipe(
  Layer.provide(CheckoutOwnership.layer),
);

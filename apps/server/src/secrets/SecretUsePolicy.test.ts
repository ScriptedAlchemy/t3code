import { assert, it } from "effect-rstest";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { SecretUseState } from "../plugins/FeatureRuntime.ts";
import * as SecretUsePolicy from "./SecretUsePolicy.ts";

const updatedInstall = () => new Map([[SecretUsePolicy.SECRET_REQUEST_SALT, new Uint8Array(32)]]);

/** One server start over `stored`, whose plugin runtime reports `state`. */
const start = Effect.fn("start")(function* (
  stored: Map<string, Uint8Array>,
  initial: SecretUseState,
  disk: { broken: boolean } = { broken: false },
) {
  const failing = <A>(work: () => A) =>
    Effect.suspend(() =>
      disk.broken
        ? Effect.fail(
            new ServerSecretStore.SecretStorePersistError({
              resource: "secret",
              cause: new Error("read-only"),
            }),
          )
        : Effect.sync(work),
    );
  let state = initial;
  const catalog = yield* SubscriptionRef.make<ReadonlyArray<ServerFeaturePlugin>>([]);
  const policy = yield* Effect.service(SecretUsePolicy.SecretUsePolicy).pipe(
    Effect.provide(
      SecretUsePolicy.layer.pipe(
        Layer.provide(
          Layer.succeed(ServerSecretStore.ServerSecretStore, {
            get: (name) => failing(() => Option.fromNullishOr(stored.get(name))),
            set: (name, value) => failing(() => void stored.set(name, value)),
            create: (name, value) => failing(() => void stored.set(name, value)),
            getOrCreateRandom: (_name, bytes) => failing(() => new Uint8Array(bytes)),
            remove: (name) => failing(() => void stored.delete(name)),
          }),
        ),
      ),
    ),
  );
  return {
    policy,
    follow: policy.follow({
      secretUse: () => state,
      catalogChanges: SubscriptionRef.changes(catalog),
    }),
    become: (next: SecretUseState) => {
      state = next;
    },
  };
});

it.effect("a new install follows upstream until a plugin runs", () =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const { policy, follow, become } = yield* start(stored, "off");
    // Nobody knows the selected plugins yet.
    assert.isTrue(policy.eachUse());
    assert.isFalse(policy.confirmed());
    yield* follow;
    assert.isFalse(policy.eachUse());
    become("starting");
    assert.isTrue(policy.eachUse());
    assert.isFalse(policy.confirmed());
    become("on");
    assert.isTrue(policy.confirmed());
    assert.isFalse(policy.pluginDown());
    become("failed");
    assert.isFalse(policy.eachUse());
    assert.isTrue(policy.pluginDown());

    // The salt it writes later does not make it an updated install.
    stored.set(SecretUsePolicy.SECRET_REQUEST_SALT, new Uint8Array(32));
    const next = yield* start(stored, "off");
    yield* next.follow;
    assert.isFalse(next.policy.eachUse());
  }),
);

it.effect("an updated install keeps asking until the plugin has run once", () =>
  Effect.gen(function* () {
    const stored = updatedInstall();
    for (const state of ["off", "starting", "failed", "off"] as const) {
      const { policy, follow } = yield* start(stored, state);
      yield* follow;
      assert.isTrue(policy.eachUse(), state);
      assert.isTrue(policy.confirmed(), state);
      assert.isFalse(policy.pluginDown(), state);
    }
    const handedOver = yield* start(stored, "on");
    yield* handedOver.follow;
    assert.isTrue(handedOver.policy.eachUse());
    // A plugin that fails or is turned off after that leaves what upstream ships.
    handedOver.become("off");
    assert.isFalse(handedOver.policy.eachUse());
    const later = yield* start(stored, "off");
    yield* later.follow;
    assert.isFalse(later.policy.eachUse());
  }),
);

it.effect("keeps asking when the handover cannot be read or saved", () =>
  Effect.gen(function* () {
    const unreadable = yield* start(new Map(), "off", { broken: true });
    yield* unreadable.follow;
    assert.isTrue(unreadable.policy.eachUse());

    const disk = { broken: false };
    const unsaved = yield* start(updatedInstall(), "on", disk);
    disk.broken = true;
    yield* unsaved.follow;
    unsaved.become("off");
    assert.isTrue(unsaved.policy.eachUse());
  }),
);

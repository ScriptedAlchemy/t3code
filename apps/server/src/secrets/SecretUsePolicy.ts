import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type * as FeatureRuntime from "../plugins/FeatureRuntime.ts";

/** Written by every server that could answer a secret request, so it marks an existing install. */
export const SECRET_REQUEST_SALT = "secret-request-salt";
const HANDOVER = "secret-use-handover";
const HOST_KEEPS_APPROVALS = "host";
const HANDED_OVER = "plugin";

/**
 * Whether each use of a secret needs approval. A plugin's release can only turn this on. An install
 * that always asked goes on until the plugin has run once: see `tla/secret-use-handover.tla.ts`.
 */
export class SecretUsePolicy extends Context.Service<
  SecretUsePolicy,
  {
    /** True too while the host cannot tell yet, such as while an enabled plugin starts. */
    readonly eachUse: () => boolean;
    /** True only once the rule is known to apply, so its browser tools can be offered. */
    readonly confirmed: () => boolean;
    /** True while nothing asks only because an enabled plugin that would ask cannot run. */
    readonly pluginDown: () => boolean;
    readonly follow: (
      runtime: Pick<FeatureRuntime.FeatureRuntime["Service"], "secretUse" | "catalogChanges">,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/secrets/SecretUsePolicy") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const save = (state: string) => store.set(HANDOVER, new TextEncoder().encode(state));

  let held = yield* Effect.gen(function* () {
    const saved = yield* store.get(HANDOVER);
    if (Option.isSome(saved)) return new TextDecoder().decode(saved.value) !== HANDED_OVER;
    // Decided before SecretRequests creates the salt, or a new install would look like an old one.
    const existing = Option.isSome(yield* store.get(SECRET_REQUEST_SALT));
    yield* save(existing ? HOST_KEEPS_APPROVALS : HANDED_OVER);
    return existing;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not read the secret approval rule, so every use is approved", {
        errorTag: error._tag,
      }).pipe(Effect.as(true)),
    ),
  );

  let readPlugin: (() => FeatureRuntime.SecretUseState) | undefined;
  const handOver = Effect.suspend(() => {
    if (!held || readPlugin?.() !== "on") return Effect.void;
    // Saved first: if this fails, the host goes on asking beside the plugin.
    return save(HANDED_OVER).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          held = false;
        }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not hand secret approvals over to the plugin", {
          errorTag: error._tag,
        }),
      ),
    );
  });

  return SecretUsePolicy.of({
    eachUse: () => {
      const plugin = readPlugin?.();
      return held || (plugin !== "off" && plugin !== "failed");
    },
    confirmed: () => held || readPlugin?.() === "on",
    pluginDown: () => !held && readPlugin?.() === "failed",
    follow: Effect.fn("SecretUsePolicy.follow")(function* (runtime) {
      readPlugin = () => runtime.secretUse?.() ?? "off";
      yield* handOver;
      yield* runtime.catalogChanges.pipe(
        Stream.runForEach(() => handOver),
        Effect.forkScoped,
      );
    }),
  });
});

export const layer = Layer.effect(SecretUsePolicy, make);

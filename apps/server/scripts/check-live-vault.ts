import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { lastPassRelease } from "../../../packages/secret-provider-lastpass/src/release.ts";
import { onePasswordRelease } from "../../../packages/secret-provider-onepassword/src/release.ts";
import { acquireSecretFixtureArtifacts } from "../../../packages/secret-provider-fixture/scripts/artifacts.ts";
import * as ServerConfig from "../src/config.ts";
import * as Catalog from "../src/secrets/SecretProviderCatalog.ts";

class LiveVaultCheckError extends Schema.TaggedError<LiveVaultCheckError>()("LiveVaultCheckError", {
  message: Schema.String,
}) {}

const check = Effect.gen(function* () {
  const environment = yield* HostProcess.Environment;
  const provider = environment.T3_TEST_VAULT_PROVIDER;
  const account = environment.T3_TEST_VAULT_ACCOUNT;
  const profile = environment.T3_TEST_VAULT_PROFILE;
  const reference = environment.T3_TEST_VAULT_REFERENCE;
  if ((provider !== "onepassword" && provider !== "lastpass") || !account || !reference) {
    return yield* new LiveVaultCheckError({
      message: "Supply a provider, account, and designated canary reference.",
    });
  }
  if (provider === "lastpass" && (!profile || !environment.T3CODE_LASTPASS_HOST_POLICY)) {
    return yield* new LiveVaultCheckError({
      message: "LastPass requires its configured host policy and profile.",
    });
  }
  const directory = new URL(
    `../../../packages/secret-provider-${provider}/dist/federation/node/`,
    import.meta.url,
  );
  const artifact = yield* acquireSecretFixtureArtifacts(directory);
  const release =
    provider === "onepassword"
      ? onePasswordRelease(artifact.entry)
      : lastPassRelease(artifact.entry);
  yield* Effect.gen(function* () {
    const catalog = yield* Catalog.SecretProviderCatalog;
    const driver = catalog.drivers.find((item) => item.kind === release.providers[0]?.kind);
    const config = provider === "onepassword" ? { account } : { account, profile };
    if (
      !driver ||
      !catalog.isAvailable(driver.kind) ||
      // oxlint-disable-next-line t3code/no-inline-schema-compile -- The selected remote supplies its schema at runtime.
      !Schema.is(driver.definition.configSchema)(config) ||
      !driver.definition.isReference(reference)
    ) {
      return yield* new LiveVaultCheckError({
        message: "The selected driver, configuration, or canary reference is unavailable.",
      });
    }
    const [value] = yield* driver.read(config, [reference]);
    if (value !== "t3-federated-vault-canary-v1") {
      return yield* new LiveVaultCheckError({
        message: "The vault did not return the designated public canary.",
      });
    }
    yield* Console.log(`Verified ${provider} federated canary read.`);
  }).pipe(
    Effect.provide(
      Catalog.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] }),
    ),
  );
});

if (import.meta.main) {
  check.pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(HostProcess.WorkingDirectory.defaultValue(), {
        prefix: "t3-live-vault-",
      }).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto))),
    ),
    NodeRuntime.runMain,
  );
}

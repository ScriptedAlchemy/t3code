#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { onePasswordRelease } from "@t3tools/secret-provider-onepassword/release";
import {
  definition,
  OnePasswordSecretProviderConfig,
} from "@t3tools/secret-provider-onepassword/shared/definition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { acquireSecretFixtureArtifacts } from "../../../examples/secret-provider-fixture/scripts/artifacts.ts";
import * as ServerConfig from "../src/config.ts";
import * as Catalog from "../src/secrets/SecretProviderCatalog.ts";

/** Public by design: a match proves the read without a real secret ever being involved. */
const PUBLIC_CANARY = "t3-federated-vault-canary-v1";

class LiveVaultCheckError extends Schema.TaggedError<LiveVaultCheckError>()("LiveVaultCheckError", {
  message: Schema.String,
}) {}

const isConfig = Schema.is(OnePasswordSecretProviderConfig);

const checkLiveVault = Effect.fn("LiveVaultCheck.check")(function* (input: {
  readonly account: string;
  readonly reference: string;
}) {
  const config = { account: input.account };
  if (!isConfig(config) || !definition.isReference(input.reference)) {
    return yield* new LiveVaultCheckError({
      message:
        "Pass --account as op account list shows it and --reference as op://vault/item/field.",
    });
  }
  const artifact = yield* acquireSecretFixtureArtifacts(
    new URL("../../../packages/secret-provider-onepassword/dist/federation/node", import.meta.url),
  );
  const selection = {
    format: 1,
    plugins: [{ enabled: true, release: onePasswordRelease(artifact.entry) }],
  } as const;
  yield* Effect.gen(function* () {
    const catalog = yield* Catalog.SecretProviderCatalog;
    const driver = catalog.drivers.find(({ kind }) => kind === definition.kind);
    if (driver === undefined || !catalog.isAvailable(definition.kind)) {
      return yield* new LiveVaultCheckError({
        message: "The built 1Password plugin did not load.",
      });
    }
    const [value] = yield* driver.read(config, [input.reference]);
    if (value === undefined) {
      return yield* new LiveVaultCheckError({
        message: "1Password did not return the field. Check that op is installed and signed in.",
      });
    }
    // Never print the value: a mistyped reference could name a real secret.
    if (value !== PUBLIC_CANARY) {
      return yield* new LiveVaultCheckError({
        message: `The field does not hold exactly ${PUBLIC_CANARY}.`,
      });
    }
    yield* Console.log("PASS 1Password plugin read the public canary");
  }).pipe(Effect.provide(Catalog.layerFromSelection(selection)));
});

if (import.meta.main) {
  Command.make(
    "check-live-vault",
    {
      account: Flag.String("account").pipe(
        Flag.withDescription("The 1Password account, as op account list shows it."),
      ),
      reference: Flag.String("reference").pipe(
        Flag.withDescription(`The one field to read. It must hold ${PUBLIC_CANARY}.`),
      ),
    },
    checkLiveVault,
  ).pipe(
    Command.run({ version: "0.0.0" }),
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(HostProcess.WorkingDirectory.defaultValue(), {
        prefix: "t3-live-vault-",
      }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
    NodeRuntime.runMain,
  );
}

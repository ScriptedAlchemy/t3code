import type { ServerSecretProviderPlugin } from "@t3tools/plugin-api/secret-provider-server";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { fixtureSecretDescriptor, fixtureSecretIdentity, fixtureSecretKind } from "./release.ts";

const configSchema = Schema.Struct({
  account: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/)),
  retainedHint: Schema.optionalKey(Schema.String),
});

const definition = defineSecretProvider({
  kind: fixtureSecretKind,
  label: fixtureSecretDescriptor.label,
  configSchema,
  configFields: fixtureSecretDescriptor.configFields,
  isReference: (reference) => /^fixture:\/\/[a-z-]{1,64}$/.test(reference),
  referencePlaceholder: fixtureSecretDescriptor.referencePlaceholder,
  invalidReferenceMessage: fixtureSecretDescriptor.invalidReferenceMessage,
});

const driver = defineSecretProviderDriver({
  kind: fixtureSecretKind,
  definition,
  read: Effect.fn("FixtureVault.read")(function (config, references) {
    return Effect.succeed(
      references.map((reference) =>
        reference === "fixture://api-token"
          ? `synthetic-fixture-${config.account}-api-token`
          : undefined,
      ),
    );
  }),
});

export const secretProviderPlugin = {
  ...fixtureSecretIdentity,
  target: "node",
  providers: [{ localId: fixtureSecretDescriptor.localId, kind: fixtureSecretKind, driver }],
} satisfies ServerSecretProviderPlugin;

export const runtimeIdentity = { effectGen: Effect.gen, defineSecretProviderDriver };

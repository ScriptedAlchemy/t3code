import { SecretProviderKind } from "@t3tools/contracts/settings";
import type { SecretProviderPluginRelease } from "@t3tools/plugin-api/secret-provider-release";
import effectPackageJson from "effect/package.json" with { type: "json" };

export const fixtureSecretKind = SecretProviderKind.make("fixture_vault");
export const fixtureSecretIdentity = {
  pluginId: "t3/reference-vault",
  releaseId: "fixture-v1",
  hostApiVersion: "1",
} as const;

export const fixtureSecretDescriptor = {
  localId: "vault",
  kind: fixtureSecretKind,
  label: "Fixture vault",
  referencePlaceholder: "fixture://api-token",
  invalidReferenceMessage: "Use a fixture reference like fixture://api-token.",
  configFields: [
    {
      key: "account",
      label: "Account",
      description: "A synthetic account for the independent federation proof.",
      placeholder: "work",
      required: true,
      maxLength: 32,
    },
  ],
} as const;

export function fixtureSecretRelease(nodeEntry: string): SecretProviderPluginRelease {
  return {
    format: 1,
    ...fixtureSecretIdentity,
    effectVersion: effectPackageJson.version,
    providers: [fixtureSecretDescriptor],
    artifacts: { node: { entry: nodeEntry, expose: "./secret-provider" } },
  };
}

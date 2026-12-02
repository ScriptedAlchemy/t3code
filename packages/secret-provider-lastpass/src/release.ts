import { SecretProviderKind } from "@t3tools/contracts";
import type { SecretProviderPluginRelease } from "@t3tools/plugin-api/secret-provider-release";
import effectPackageJson from "effect/package.json" with { type: "json" };

export const lastPassIdentity = {
  pluginId: "t3/lastpass",
  releaseId: "lastpass-v1",
  hostApiVersion: "1",
} as const;

export const lastPassDescriptor = {
  localId: "vault",
  kind: SecretProviderKind.make("lastpass"),
  label: "LastPass",
  capabilities: ["status", "unlock", "interactiveRead"],
  referencePlaceholder: "lastpass://123456789/password",
  invalidReferenceMessage:
    "Use a numeric LastPass item ID followed by /password, /username, or /note.",
  configFields: [
    {
      key: "account",
      label: "Account",
      description: "The exact account email reported by the LastPass CLI for this profile.",
      placeholder: "name@example.com",
      required: true,
      maxLength: 253,
    },
    {
      key: "profile",
      label: "Profile",
      description: "A LastPass profile alias configured on this environment's execution host.",
      placeholder: "work",
      required: true,
      maxLength: 64,
    },
  ],
} as const;

export function lastPassRelease(nodeEntry: string): SecretProviderPluginRelease {
  return {
    format: 1,
    ...lastPassIdentity,
    effectVersion: effectPackageJson.version,
    providers: [lastPassDescriptor],
    artifacts: { node: { entry: nodeEntry, expose: "./secret-provider" } },
  };
}

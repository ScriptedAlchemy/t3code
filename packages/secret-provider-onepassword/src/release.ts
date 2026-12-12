import { BUILT_IN_PROVIDER_PLUGIN_ID } from "@t3tools/plugin-api/release";
import {
  SECRET_PROVIDER_PLUGIN_API_VERSION,
  type SecretProviderPluginRelease,
} from "@t3tools/plugin-api/secret-provider-release";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { definition } from "./shared/definition.ts";

export const onePasswordIdentity = {
  pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
  releaseId: "one-password-v1",
  hostApiVersion: SECRET_PROVIDER_PLUGIN_API_VERSION,
} as const;

export function onePasswordRelease(entry: string): SecretProviderPluginRelease {
  return {
    format: 1,
    ...onePasswordIdentity,
    effectVersion: effectPackageJson.version,
    providers: [
      {
        localId: definition.kind,
        kind: definition.kind,
        label: definition.label,
        configFields: definition.configFields ?? [],
        referencePlaceholder: definition.referencePlaceholder,
        invalidReferenceMessage: definition.invalidReferenceMessage,
      },
    ],
    artifacts: { node: { entry, expose: "./secret-provider" } },
  };
}

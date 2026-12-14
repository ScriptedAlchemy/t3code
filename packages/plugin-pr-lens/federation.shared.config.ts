// @effect-diagnostics-next-line nodeBuiltinImport:off -- Match resolved public imports to the host's shared module identity.
import * as NodeURL from "node:url";
import { featureShareConfig } from "@t3tools/plugin-api/feature-sharing";
import { uiClientShareKeys, uiShareConfig } from "@t3tools/plugin-api/ui-sharing";

const featureShares = [
  "@t3tools/plugin-api/feature",
  "@t3tools/plugin-api/feature-client",
  "effect/Schema",
] as const;

export const prLensProducerShares = Object.fromEntries(
  [...uiClientShareKeys, ...featureShares].flatMap((key) => {
    const shared = featureShares.some((feature) => feature === key)
      ? featureShareConfig(key)
      : uiShareConfig(key);
    const config = { ...shared, shareKey: key, import: false as const };
    return [
      [key, config],
      [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
    ];
  }),
);

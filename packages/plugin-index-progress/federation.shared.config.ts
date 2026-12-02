// @effect-diagnostics-next-line nodeBuiltinImport:off -- Public import aliases must consume the exact host module identity.
import * as NodeURL from "node:url";
import { featureShareConfig } from "@t3tools/plugin-api/feature-sharing";

export const producerShares = (keys: ReadonlyArray<string>) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...featureShareConfig(key), shareKey: key, import: false as const };
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );

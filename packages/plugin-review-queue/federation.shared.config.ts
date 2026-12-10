// @effect-diagnostics-next-line nodeBuiltinImport:off -- Match resolved public imports to the host's shared module identity.
import * as NodeURL from "node:url";
import { uiClientShareKeys, uiShareConfig } from "@t3tools/plugin-api/ui-sharing";

export const reviewQueueProducerShares = Object.fromEntries(
  uiClientShareKeys.flatMap((key) => {
    const config = { ...uiShareConfig(key), shareKey: key, import: false as const };
    return [
      [key, config],
      [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
    ];
  }),
);

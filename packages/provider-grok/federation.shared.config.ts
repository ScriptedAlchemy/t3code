// @effect-diagnostics-next-line nodeBuiltinImport:off -- Federation's build config matches resolved source files.
import * as NodeURL from "node:url";

import { grokShareConfig } from "./src/federation/sharedKeys.ts";

export const grokProducerShares = (keys: ReadonlyArray<string>) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...grokShareConfig(key), shareKey: key, import: false as const };
      // Helpers also reach host service modules through relative imports.
      return [
        [key, config] as const,
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config] as const,
      ];
    }),
  );

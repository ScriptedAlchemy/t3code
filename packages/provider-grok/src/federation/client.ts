import type { ClientProviderPlugin } from "@t3tools/plugin-api/client";

import { grokClient } from "../client.ts";
import { grokPluginIdentity } from "./release.ts";

export const providerPlugin = {
  ...grokPluginIdentity,
  target: "web",
  providers: [{ localId: "grok", driverKind: grokClient.driverKind, client: grokClient }],
} satisfies ClientProviderPlugin;

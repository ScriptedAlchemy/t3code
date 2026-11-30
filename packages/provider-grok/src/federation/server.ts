import type { ServerProviderPlugin } from "@t3tools/plugin-api/server";
import type { ProviderUsageReaderEnv } from "@t3tools/provider-core/server/driver";

import { GrokDriver, type GrokDriverEnv } from "../server.ts";
import { grokPluginIdentity } from "./release.ts";

export const providerPlugin = {
  ...grokPluginIdentity,
  target: "node",
  providers: [{ localId: "grok", driverKind: GrokDriver.driverKind, driver: GrokDriver }],
} satisfies ServerProviderPlugin<GrokDriverEnv, ProviderUsageReaderEnv<typeof GrokDriver>>;

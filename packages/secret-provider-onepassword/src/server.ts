import type { ServerSecretProviderPlugin } from "@t3tools/plugin-api/secret-provider-server";

import { onePasswordIdentity } from "./release.ts";
import { driver } from "./server/driver.ts";

export const secretProviderPlugin = {
  ...onePasswordIdentity,
  target: "node",
  providers: [{ localId: driver.kind, kind: driver.kind, driver }],
} satisfies ServerSecretProviderPlugin;

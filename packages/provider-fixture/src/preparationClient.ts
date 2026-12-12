import type { ClientProviderPlugin } from "@t3tools/plugin-api/client";

import { preparationIdentity } from "./preparationMetadata.ts";

export const providerPlugin = {
  ...preparationIdentity,
  target: "web",
  providers: [],
} satisfies ClientProviderPlugin;

import type { ServerSecretProviderPlugin } from "@t3tools/plugin-api/secret-provider-server";

import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as Effect from "effect/Effect";

import { onePasswordIdentity } from "./release.ts";
import { driver } from "./server/driver.ts";

export const secretProviderPlugin = {
  ...onePasswordIdentity,
  target: "node",
  providers: [{ localId: driver.kind, kind: driver.kind, driver }],
} satisfies ServerSecretProviderPlugin;

export const runtimeIdentity = { effectGen: Effect.gen, defineSecretProviderDriver };

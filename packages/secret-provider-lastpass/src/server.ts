import type { ServerSecretProviderPlugin } from "@t3tools/plugin-api/secret-provider-server";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as Effect from "effect/Effect";

import { lastPassDescriptor, lastPassIdentity } from "./release.ts";
import { makeLastPassDriver } from "./server/driver.ts";
import { decodeLastPassHostPolicy, LASTPASS_HOST_POLICY_ENV } from "./server/policy.ts";

const driver = makeLastPassDriver(decodeLastPassHostPolicy(process.env[LASTPASS_HOST_POLICY_ENV]));

export const secretProviderPlugin = {
  ...lastPassIdentity,
  target: "node",
  providers: [{ localId: lastPassDescriptor.localId, kind: lastPassDescriptor.kind, driver }],
} satisfies ServerSecretProviderPlugin;

export const runtimeIdentity = { effectGen: Effect.gen, defineSecretProviderDriver };

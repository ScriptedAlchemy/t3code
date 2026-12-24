import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";

import { requestNavigationIdentity } from "./requestNavigationMetadata.ts";

/** The host offers request navigation only while the page's own release runs on the server. */
export const featurePlugin = {
  ...requestNavigationIdentity,
  target: "node",
  activate: Effect.succeed([]),
} satisfies ServerFeaturePlugin;

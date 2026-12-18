import * as Contracts from "@t3tools/contracts";
import * as Feature from "@t3tools/plugin-api/feature";
import * as FeatureServer from "@t3tools/plugin-api/feature-server";
import { featureNodeShareKeys, makeFeatureHostShares } from "@t3tools/plugin-api/feature-sharing";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

const featureNodeModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/feature": Feature,
  "@t3tools/plugin-api/feature-server": FeatureServer,
  "effect/Context": Context,
  "effect/Effect": Effect,
  "effect/Schema": Schema,
  "effect/Scope": Scope,
} satisfies Record<(typeof featureNodeShareKeys)[number], object>;

export const featureNodeShares = makeFeatureHostShares(featureNodeModules);

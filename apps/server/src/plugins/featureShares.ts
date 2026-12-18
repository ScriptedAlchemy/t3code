import * as Contracts from "@t3tools/contracts";
import * as Feature from "@t3tools/plugin-api/feature";
import * as FeatureContext from "@t3tools/plugin-api/feature-context";
import * as FeatureEvidence from "@t3tools/plugin-api/feature-evidence";
import * as FeatureProjectWorkers from "@t3tools/plugin-api/feature-project-workers";
import * as FeatureResources from "@t3tools/plugin-api/feature-resources";
import * as FeatureServer from "@t3tools/plugin-api/feature-server";
import * as FeatureState from "@t3tools/plugin-api/feature-state";
import {
  featureEffectModules,
  featureNodeShareKeys,
  makeFeatureHostShares,
} from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";

const featureNodeModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/feature": Feature,
  "@t3tools/plugin-api/feature-server": FeatureServer,
  "@t3tools/plugin-api/feature-state": FeatureState,
  "@t3tools/plugin-api/feature-context": FeatureContext,
  "@t3tools/plugin-api/feature-evidence": FeatureEvidence,
  "@t3tools/plugin-api/feature-project-workers": FeatureProjectWorkers,
  "@t3tools/plugin-api/feature-resources": FeatureResources,
  ...featureEffectModules(EffectModules),
} satisfies Record<Exclude<(typeof featureNodeShareKeys)[number], "effect/">, object>;

export const featureNodeShares = makeFeatureHostShares(featureNodeModules);

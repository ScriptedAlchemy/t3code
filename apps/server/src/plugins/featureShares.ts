import * as Contracts from "@t3tools/contracts";
import * as Feature from "@t3tools/plugin-api/feature";
import * as FeatureServer from "@t3tools/plugin-api/feature-server";
import * as FeatureEvidence from "@t3tools/plugin-api/feature-evidence";
import * as FeatureServices from "@t3tools/plugin-api/feature-services";
import * as FeatureState from "@t3tools/plugin-api/feature-state";
import * as FeatureProjectStorage from "@t3tools/plugin-api/feature-project-storage";
import * as FeatureProjectWorkers from "@t3tools/plugin-api/feature-project-workers";
import * as FeatureDomain from "@t3tools/plugin-api/feature-domain";
import * as FeatureGeneration from "@t3tools/plugin-api/feature-generation";
import * as FeatureFinalization from "@t3tools/plugin-api/feature-finalization";
import * as FeatureContext from "@t3tools/plugin-api/feature-context";
import * as FeatureThreadPolicy from "@t3tools/plugin-api/feature-thread-policy";
import * as FeaturePreview from "@t3tools/plugin-api/feature-preview";
import * as FeatureResources from "@t3tools/plugin-api/feature-resources";
import { featureNodeShareKeys, makeFeatureHostShares } from "@t3tools/plugin-api/feature-sharing";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Result from "effect/Result";

const featureNodeModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/feature": Feature,
  "@t3tools/plugin-api/feature-server": FeatureServer,
  "@t3tools/plugin-api/feature-evidence": FeatureEvidence,
  "@t3tools/plugin-api/feature-services": FeatureServices,
  "@t3tools/plugin-api/feature-state": FeatureState,
  "@t3tools/plugin-api/feature-project-storage": FeatureProjectStorage,
  "@t3tools/plugin-api/feature-project-workers": FeatureProjectWorkers,
  "@t3tools/plugin-api/feature-domain": FeatureDomain,
  "@t3tools/plugin-api/feature-generation": FeatureGeneration,
  "@t3tools/plugin-api/feature-finalization": FeatureFinalization,
  "@t3tools/plugin-api/feature-context": FeatureContext,
  "@t3tools/plugin-api/feature-thread-policy": FeatureThreadPolicy,
  "@t3tools/plugin-api/feature-resources": FeatureResources,
  "@t3tools/plugin-api/feature-preview": FeaturePreview,
  "effect/DateTime": DateTime,
  "effect/Context": Context,
  "effect/Effect": Effect,
  "effect/Schema": Schema,
  "effect/Scope": Scope,
  "effect/Stream": Stream,
  "effect/Result": Result,
} satisfies Record<(typeof featureNodeShareKeys)[number], object>;

export const featureNodeShares = makeFeatureHostShares(featureNodeModules);

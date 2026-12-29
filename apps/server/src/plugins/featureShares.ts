// oxlint-disable-next-line eslint/no-restricted-imports -- Hosts share the package root with plugins.
import * as Contracts from "@t3tools/contracts";
import * as Feature from "@t3tools/plugin-api/feature";
import * as FeatureContext from "@t3tools/plugin-api/feature-context";
import * as FeatureThreadPolicy from "@t3tools/plugin-api/feature-thread-policy";
import * as FeatureEvidence from "@t3tools/plugin-api/feature-evidence";
import * as FeaturePreview from "@t3tools/plugin-api/feature-preview";
import * as FeatureProjectWorkers from "@t3tools/plugin-api/feature-project-workers";
import * as FeatureResources from "@t3tools/plugin-api/feature-resources";
import * as FeatureSkillPack from "@t3tools/plugin-api/feature-skill-pack";
import * as FeatureServer from "@t3tools/plugin-api/feature-server";
import * as FeatureState from "@t3tools/plugin-api/feature-state";
import {
  featureEffectModules,
  featureNodeShareKeys,
  makeFeatureHostShares,
} from "@t3tools/plugin-api/feature-sharing";
import * as FeatureDomain from "@t3tools/plugin-api/feature-domain";
import * as FeatureProjectStorage from "@t3tools/plugin-api/feature-project-storage";
import * as FeatureServices from "@t3tools/plugin-api/feature-services";
import * as FeatureGeneration from "@t3tools/plugin-api/feature-generation";
import * as FeatureFinalization from "@t3tools/plugin-api/feature-finalization";
import * as EffectModules from "effect";

const featureNodeModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/feature": Feature,
  "@t3tools/plugin-api/feature-server": FeatureServer,
  "@t3tools/plugin-api/feature-skill-pack": FeatureSkillPack,
  "@t3tools/plugin-api/feature-state": FeatureState,
  "@t3tools/plugin-api/feature-context": FeatureContext,
  "@t3tools/plugin-api/feature-thread-policy": FeatureThreadPolicy,
  "@t3tools/plugin-api/feature-evidence": FeatureEvidence,
  "@t3tools/plugin-api/feature-preview": FeaturePreview,
  "@t3tools/plugin-api/feature-project-workers": FeatureProjectWorkers,
  "@t3tools/plugin-api/feature-resources": FeatureResources,
  "@t3tools/plugin-api/feature-domain": FeatureDomain,
  "@t3tools/plugin-api/feature-project-storage": FeatureProjectStorage,
  "@t3tools/plugin-api/feature-services": FeatureServices,
  "@t3tools/plugin-api/feature-generation": FeatureGeneration,
  "@t3tools/plugin-api/feature-finalization": FeatureFinalization,
  ...featureEffectModules(EffectModules),
} satisfies Record<Exclude<(typeof featureNodeShareKeys)[number], "effect/">, object>;

export const featureNodeShares = makeFeatureHostShares(featureNodeModules);

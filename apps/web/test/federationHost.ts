import { createInstance } from "@module-federation/runtime";
import * as Router from "@tanstack/react-router";
// oxlint-disable-next-line eslint/no-restricted-imports -- Hosts share the package root with plugins.
import * as Contracts from "@t3tools/contracts";
import * as PluginFeature from "@t3tools/plugin-api/feature";
import * as PluginFeatureClient from "@t3tools/plugin-api/feature-client";
import {
  featureClientShareKeys,
  featureEffectModules,
  makeFeatureHostShares,
} from "@t3tools/plugin-api/feature-sharing";
import * as PluginUi from "@t3tools/plugin-api/ui";
import {
  makeUiHostContextShares,
  makeUiHostShares,
  uiClientShareKeys,
} from "@t3tools/plugin-api/ui-sharing";
import * as FeatureDomain from "@t3tools/plugin-api/feature-domain";
import * as FeatureServices from "@t3tools/plugin-api/feature-services";
import * as FeatureSubscription from "@t3tools/plugin-api/feature-subscription";
import * as EffectModules from "effect";
import * as Translation from "gt-react";
import * as JsxDevRuntime from "react/jsx-dev-runtime";
import * as JsxRuntime from "react/jsx-runtime";
import * as React from "react";

import { contextVersions } from "../rsbuild/contextVersions";
import { providerClientShares } from "../src/federation/shares";

const featureModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/feature": PluginFeature,
  "@t3tools/plugin-api/feature-client": PluginFeatureClient,
  "@t3tools/plugin-api/feature-domain": FeatureDomain,
  "@t3tools/plugin-api/feature-services": FeatureServices,
  "@t3tools/plugin-api/feature-subscription": FeatureSubscription,
  ...featureEffectModules(EffectModules),
} satisfies Record<
  Exclude<(typeof featureClientShareKeys)[number], (typeof uiClientShareKeys)[number] | "effect/">,
  object
>;

const uiModules = {
  react: React,
  "react/jsx-runtime": JsxRuntime,
  "react/jsx-dev-runtime": JsxDevRuntime,
  "@t3tools/plugin-api/ui": PluginUi,
} satisfies Record<(typeof uiClientShareKeys)[number], object>;

const contexts = makeUiHostContextShares(
  { "@tanstack/react-router": Router, "gt-react": Translation },
  contextVersions,
);
const uiClientShares = makeUiHostShares(uiModules);
const featureClientShares = makeFeatureHostShares(featureModules);

export function createTestFederationHost() {
  return createInstance({
    name: "t3_web_host",
    remotes: [],
    shared: { ...providerClientShares, ...contexts, ...uiClientShares, ...featureClientShares },
    shareStrategy: "loaded-first",
  });
}

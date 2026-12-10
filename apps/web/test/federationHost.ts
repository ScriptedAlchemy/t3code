import { createInstance } from "@module-federation/runtime";
import * as Contracts from "@t3tools/contracts";
import * as PluginFeature from "@t3tools/plugin-api/feature";
import * as PluginFeatureClient from "@t3tools/plugin-api/feature-client";
import * as PluginFeatureDomain from "@t3tools/plugin-api/feature-domain";
import * as PluginFeatureServices from "@t3tools/plugin-api/feature-services";
import { featureClientShareKeys, makeFeatureHostShares } from "@t3tools/plugin-api/feature-sharing";
import * as PluginUi from "@t3tools/plugin-api/ui";
import { makeUiHostShares, uiClientShareKeys } from "@t3tools/plugin-api/ui-sharing";
import * as EffectContext from "effect/Context";
import * as EffectEffect from "effect/Effect";
import * as EffectSchema from "effect/Schema";
import * as EffectScope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as JsxDevRuntime from "react/jsx-dev-runtime";
import * as JsxRuntime from "react/jsx-runtime";
import * as React from "react";

import { providerClientShares } from "../src/federation/shares";

const featureModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/feature": PluginFeature,
  "@t3tools/plugin-api/feature-client": PluginFeatureClient,
  "@t3tools/plugin-api/feature-domain": PluginFeatureDomain,
  "@t3tools/plugin-api/feature-services": PluginFeatureServices,
  "effect/Context": EffectContext,
  "effect/Effect": EffectEffect,
  "effect/Schema": EffectSchema,
  "effect/Scope": EffectScope,
  "effect/crypto/SecureRandom": SecureRandom,
} satisfies Record<
  Exclude<(typeof featureClientShareKeys)[number], (typeof uiClientShareKeys)[number]>,
  object
>;

const uiModules = {
  react: React,
  "react/jsx-runtime": JsxRuntime,
  "react/jsx-dev-runtime": JsxDevRuntime,
  "@t3tools/plugin-api/ui": PluginUi,
} satisfies Record<(typeof uiClientShareKeys)[number], object>;

const uiClientShares = makeUiHostShares(uiModules);
const featureClientShares = makeFeatureHostShares(featureModules);

export function createTestFederationHost() {
  return createInstance({
    name: "t3_web_host",
    remotes: [],
    shared: { ...providerClientShares, ...uiClientShares, ...featureClientShares },
    shareStrategy: "loaded-first",
  });
}

import * as Contracts from "@t3tools/contracts";
import * as PluginFeature from "@t3tools/plugin-api/feature";
import * as PluginFeatureClient from "@t3tools/plugin-api/feature-client";
import * as PluginFeatureDomain from "@t3tools/plugin-api/feature-domain";
import { featureClientShareKeys, makeFeatureHostShares } from "@t3tools/plugin-api/feature-sharing";
import * as PluginUi from "@t3tools/plugin-api/ui";
import { makeUiHostShares, uiClientShareKeys } from "@t3tools/plugin-api/ui-sharing";
import * as EffectSchema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as React from "react";
import * as JsxRuntime from "react/jsx-runtime";
import * as JsxDevRuntime from "react/jsx-dev-runtime";

const featureModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/feature": PluginFeature,
  "@t3tools/plugin-api/feature-client": PluginFeatureClient,
  "@t3tools/plugin-api/feature-domain": PluginFeatureDomain,
  "effect/Schema": EffectSchema,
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

export const uiClientShares = {
  ...makeUiHostShares(uiModules),
  ...makeFeatureHostShares(featureModules),
};

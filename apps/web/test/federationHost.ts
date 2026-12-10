import { createInstance } from "@module-federation/runtime";
import * as Contracts from "@t3tools/contracts";
import * as PluginFeature from "@t3tools/plugin-api/feature";
import * as PluginFeatureClient from "@t3tools/plugin-api/feature-client";
import * as PluginFeatureDomain from "@t3tools/plugin-api/feature-domain";
import { featureClientShareKeys, makeFeatureHostShares } from "@t3tools/plugin-api/feature-sharing";
import * as PluginUi from "@t3tools/plugin-api/ui";
import {
  makeUiHostContextShares,
  makeUiHostShares,
  uiClientShareKeys,
  uiHostContextShareKeys,
} from "@t3tools/plugin-api/ui-sharing";
import * as ReactRouter from "@tanstack/react-router";
import * as EffectSchema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as GtReact from "gt-react";
import * as JsxDevRuntime from "react/jsx-dev-runtime";
import * as JsxRuntime from "react/jsx-runtime";
import * as React from "react";

import { providerClientShares } from "../src/federation/shares";

import reactRouterPackageJson from "@tanstack/react-router/package.json" with { type: "json" };
import webPackageJson from "../package.json" with { type: "json" };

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

const gtReactVersion = webPackageJson.dependencies["gt-react"]!;
if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(gtReactVersion))
  throw new Error(`gt-react must be pinned to an exact version, found '${gtReactVersion}'.`);

const hostContextModules = {
  "@tanstack/react-router": ReactRouter,
  "gt-react": GtReact,
} satisfies Record<(typeof uiHostContextShareKeys)[number], object>;

const uiClientShares = makeUiHostShares(uiModules);
const hostContextShares = makeUiHostContextShares(hostContextModules, {
  reactRouter: reactRouterPackageJson.version,
  gtReact: gtReactVersion,
});
const featureClientShares = makeFeatureHostShares(featureModules);

export function createTestFederationHost() {
  return createInstance({
    name: "t3_web_host",
    remotes: [],
    shared: {
      ...providerClientShares,
      ...uiClientShares,
      ...hostContextShares,
      ...featureClientShares,
    },
    shareStrategy: "loaded-first",
  });
}

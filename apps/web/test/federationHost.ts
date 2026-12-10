import { createInstance } from "@module-federation/runtime";
import * as PluginUi from "@t3tools/plugin-api/ui";
import { makeUiHostShares, uiClientShareKeys } from "@t3tools/plugin-api/ui-sharing";
import * as JsxDevRuntime from "react/jsx-dev-runtime";
import * as JsxRuntime from "react/jsx-runtime";
import * as React from "react";

import { providerClientShares } from "../src/federation/shares";

const uiModules = {
  react: React,
  "react/jsx-runtime": JsxRuntime,
  "react/jsx-dev-runtime": JsxDevRuntime,
  "@t3tools/plugin-api/ui": PluginUi,
} satisfies Record<(typeof uiClientShareKeys)[number], object>;

const uiClientShares = makeUiHostShares(uiModules);

export function createTestFederationHost() {
  return createInstance({
    name: "t3_web_host",
    remotes: [],
    shared: { ...providerClientShares, ...uiClientShares },
    shareStrategy: "loaded-first",
  });
}

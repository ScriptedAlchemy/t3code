import * as PluginUi from "@t3tools/plugin-api/ui";
import { makeUiHostShares, uiClientShareKeys } from "@t3tools/plugin-api/ui-sharing";
import * as React from "react";
import * as JsxRuntime from "react/jsx-runtime";
import * as JsxDevRuntime from "react/jsx-dev-runtime";

const modules = {
  react: React,
  "react/jsx-runtime": JsxRuntime,
  "react/jsx-dev-runtime": JsxDevRuntime,
  "@t3tools/plugin-api/ui": PluginUi,
} satisfies Record<(typeof uiClientShareKeys)[number], object>;

export const uiClientShares = makeUiHostShares(modules);

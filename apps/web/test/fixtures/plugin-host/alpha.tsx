import { lazy } from "react";

import { definePlugin } from "./plugin";

export { hasHostHooks } from "./plugin";
export const uiPlugin = definePlugin(
  "alpha",
  lazy(() => import("plugin_child/probe").then((child) => ({ default: child.ChildProbe }))),
);

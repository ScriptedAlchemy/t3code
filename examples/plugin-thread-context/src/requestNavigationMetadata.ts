import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

export const requestNavigationIdentity = {
  pluginId: "t3/request-navigation-fixture",
  releaseId: "request-navigation-v1",
  hostApiVersion: "1",
} as const;
export const requestPage = {
  localId: "overview",
  kind: "navigation.page",
  order: 60,
  title: "Request overview",
} as const;
export const requestPanel = {
  localId: "shelf",
  kind: "workspace.panel",
  order: 60,
  title: "Request shelf",
} as const;
export const requestPageButton = "Open request from page";
export const requestPanelButton = "Open request from panel";

export const requestNavigationRelease = (entry: string) =>
  ({
    format: 29,
    ...requestNavigationIdentity,
    ...featureHostCompatibility,
    operations: [],
    contributions: [requestPage, requestPanel],
    artifacts: {
      node: { entry, expose: "./feature" },
      web: { entry: "web/mf-manifest.json", expose: "./ui" },
    },
  }) as const satisfies FeaturePluginRelease;

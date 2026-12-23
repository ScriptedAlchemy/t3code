import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

export const draftIdentity = {
  pluginId: "t3/draft-fixture",
  releaseId: "draft-fixture-v1",
  hostApiVersion: "1",
} as const;
export const draftButton = "Insert fixture text";
export const draftText = "Added by the composer plugin";

// Scripts import this, so it must not bring in the UI types, which pull React into the server.
export const draftRelease = {
  format: 1,
  ...draftIdentity,
  reactVersion: featureHostCompatibility.reactVersion,
  contributions: [{ localId: "insert", kind: "toolbar", order: 10 }],
  artifacts: { web: { entry: "/federation/draft-fixture/mf-manifest.json", expose: "./ui" } },
} as const;

import type { FeatureContextDeclaration } from "@t3tools/plugin-api/feature-context";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

export const memoryIdentity = {
  pluginId: "t3/project-memory-fixture",
  releaseId: "project-memory-v1",
  hostApiVersion: featureHostCompatibility.hostApiVersion,
} as const;

/** Cites the first message of the thread that a prompt names as `cite:<thread id>`. */
export const memoryContext = {
  localId: "memory",
  version: 1,
  order: 30,
  policy: "optional",
  maxTokens: 256,
  phases: ["start"],
  handoffSummary: "1",
} as const satisfies FeatureContextDeclaration;

export const memoryRelease = (entry: string): FeaturePluginRelease => ({
  format: 29,
  ...memoryIdentity,
  ...featureHostCompatibility,
  evidence: { version: "3", projectThreads: true },
  contexts: [memoryContext],
  operations: [],
  contributions: [],
  artifacts: { node: { entry, expose: "./feature" } },
});

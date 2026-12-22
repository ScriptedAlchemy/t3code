import type { FeatureContextDeclaration } from "@t3tools/plugin-api/feature-context";
import { defineFeatureCommand } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const SourceState = Schema.Struct({
  text: Schema.NullOr(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024))),
});

export const setSource = defineFeatureCommand({
  localId: "set-source",
  version: "1",
  input: SourceState,
  output: Schema.Struct({ present: Schema.Boolean }),
  error: Schema.Never,
});

function source(localId: string, policy: FeatureContextDeclaration["policy"], order: number) {
  const identity = {
    pluginId: `t3/context-${localId}-fixture`,
    releaseId: `context-${localId}-v1`,
    hostApiVersion: featureHostCompatibility.hostApiVersion,
  };
  const domain = {
    localId,
    stateVersion: 1,
    commands: [{ localId: setSource.localId, version: setSource.version }],
    events: [],
    tasks: [],
  };
  const declaration = {
    localId,
    version: 1,
    order,
    policy,
    maxTokens: 64,
    phases: ["start", "steer"],
  } as const satisfies FeatureContextDeclaration;
  const release = (entry: string): FeaturePluginRelease => ({
    format: 29,
    ...identity,
    ...featureHostCompatibility,
    domains: [domain],
    contexts: [declaration],
    operations: [],
    contributions: [],
    artifacts: { node: { entry, expose: "./feature" } },
  });
  return { identity, domain, declaration, release };
}

export const notes = source("notes", "optional", 20);
export const policy = source("policy", "required", 10);

import type { FeatureContextDeclaration } from "@t3tools/plugin-api/feature-context";
import {
  defineFeatureCommand,
  type FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const contextNotesIdentity = {
  pluginId: "t3/context-notes-fixture",
  releaseId: "context-notes-v1",
  hostApiVersion: "1",
} as const;

export const ContextNotesState = Schema.Struct({
  text: Schema.NullOr(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1_024))),
});

export const writeContextNote = defineFeatureCommand({
  localId: "write-note",
  version: "1",
  input: ContextNotesState,
  output: Schema.Struct({ present: Schema.Boolean }),
  error: Schema.Never,
});

export const contextNotesDomain = {
  localId: "notes",
  stateVersion: 1,
  commands: [{ localId: writeContextNote.localId, version: writeContextNote.version }],
  events: [],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;

export const contextNotesDeclaration = {
  localId: "notes",
  version: 1,
  order: 20,
  policy: "optional",
  maxTokens: 64,
  phases: ["start", "steer"],
} as const satisfies FeatureContextDeclaration;

export function contextNotesRelease(nodeEntry: string): FeaturePluginRelease {
  return {
    format: 6,
    ...contextNotesIdentity,
    ...featureHostCompatibility,
    domains: [contextNotesDomain],
    contexts: [contextNotesDeclaration],
    operations: [],
    contributions: [],
    artifacts: { node: { entry: nodeEntry, expose: "./context-notes" } },
  };
}

import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeatureContextDeclaration } from "@t3tools/plugin-api/feature-context";
import * as Schema from "effect/Schema";

import { TlaReport } from "./model.ts";

export const identity = {
  pluginId: "t3/tla-ts",
  releaseId: "tla-ts-v1",
  hostApiVersion: "1",
} as const;

export const WORKER_ID = "check";
export const WORKER_RESOURCE_ID = "worker";

export const resultsOperation = defineFeatureOperation({
  localId: "tla-results",
  version: "1",
  scope: "thread",
  access: "read",
  requiresCheckout: true,
  input: Schema.Struct({}),
  output: TlaReport,
  error: Schema.Literal("unavailable"),
});

export const contextDeclaration = {
  localId: "tla-feedback",
  version: 1,
  order: 200,
  policy: "optional",
  maxTokens: 2_500,
  phases: ["start", "steer"],
} as const satisfies FeatureContextDeclaration;

export const toolDeclaration = {
  localId: "tla_results",
  title: "Check TLA-ts models",
  description:
    "Model-check the standalone TLA-ts files in tla/*.tla.ts of this thread's checkout. Reports verdicts, failed properties and action traces, including invalid or inconclusive models. A pass covers only what the model represents.",
  access: "read",
  operationId: resultsOperation.localId,
} as const;

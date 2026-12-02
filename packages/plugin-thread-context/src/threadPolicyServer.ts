import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ThreadPolicyConfig,
  threadPolicyDeclaration,
  threadPolicyIdentity,
} from "./threadPolicyMetadata.ts";

export const featurePlugin = {
  ...threadPolicyIdentity,
  target: "node",
  threadKinds: [{ declaration: threadPolicyDeclaration, config: ThreadPolicyConfig }],
  activate: Effect.succeed([]),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureThreadKindDeclaration,
  effectGen: Effect.gen,
  schemaStruct: Schema.Struct,
};

import type {
  FeatureDomainDeclaration,
  FeatureDomainImplementation,
  FeatureDomainPlan,
  FeatureHostIntent,
} from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as Schema from "effect/Schema";

export const compositionRoutingIdentity = {
  pluginId: "t3/composition-routing-fixture",
  releaseId: "composition-routing-v1",
  hostApiVersion: "1",
} as const;
export const compositionContinuationIdentity = {
  pluginId: "t3/composition-continuation-fixture",
  releaseId: "composition-continuation-v1",
  hostApiVersion: "1",
} as const;

// Both plugins use the same local names, so only the plugin ID keeps their state apart.
export const compositionDomain = {
  localId: "decisions",
  stateVersion: 1,
  commands: [],
  events: [{ localId: "decided", version: 1 }],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;
const State = Schema.Struct({ decisions: Schema.Int });
export const decodeDecisions = Schema.decodeUnknownSync(State);
export const compositionDomainImplementation = {
  declaration: compositionDomain,
  state: State,
  initialState: { decisions: 0 },
  commands: [],
  events: [{ ...compositionDomain.events[0], payload: State }],
  tasks: [],
} satisfies FeatureDomainImplementation;
/** Counts one decision and records it as one event. */
export const decidePlan = (
  current: unknown,
  intents: ReadonlyArray<FeatureHostIntent> = [],
): FeatureDomainPlan => {
  const state = { decisions: decodeDecisions(current).decisions + 1 };
  return {
    state,
    events: [{ ...compositionDomain.events[0], payload: state }],
    intents: [...intents],
    jobs: [],
    result: null,
  };
};

const handler = {
  type: "plugin",
  localId: "propose",
  contractVersion: "1",
  domainId: compositionDomain.localId,
} as const;
const builtin = { type: "builtin", localId: "chat", contractVersion: "1" } as const;
const kind = { localId: "review", contractVersion: "1", configVersion: 1 } as const;
export const compositionRoutingKind = {
  ...kind,
  routing: handler,
  continuation: builtin,
} as const satisfies FeatureThreadKindDeclaration;
export const compositionContinuationKind = {
  ...kind,
  routing: builtin,
  continuation: { ...handler, maxContinuations: 2 },
} as const satisfies FeatureThreadKindDeclaration;

export const compositionTask = (text: string) => `Review this request: ${text}`;
export const compositionFollowUp = (result: string) => `Continue from this result: ${result}`;

const release = {
  format: 29,
  ...featureHostCompatibility,
  domains: [compositionDomain],
  operations: [],
  contributions: [],
} as const;
export const compositionRoutingRelease = (entry: string): FeaturePluginRelease => ({
  ...release,
  ...compositionRoutingIdentity,
  threadKinds: [compositionRoutingKind],
  artifacts: { node: { entry, expose: "./feature" } },
});
export const compositionContinuationRelease = (entry: string): FeaturePluginRelease => ({
  ...release,
  ...compositionContinuationIdentity,
  threadKinds: [compositionContinuationKind],
  artifacts: { node: { entry, expose: "./feature" } },
});

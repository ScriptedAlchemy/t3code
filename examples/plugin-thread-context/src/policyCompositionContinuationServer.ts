import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  compositionContinuationIdentity,
  compositionContinuationKind,
  compositionDomainImplementation,
  decidePlan,
  compositionFollowUp,
} from "./policyCompositionMetadata.ts";

const Config = Schema.Struct({ requireApproval: Schema.Boolean });
const decodeConfig = Schema.decodeUnknownSync(Config);
let calls = 0;

/** @public Loaded by its Module Federation expose. */
export const featurePlugin = {
  ...compositionContinuationIdentity,
  target: "node",
  activate: Effect.succeed([]),
  domains: [compositionDomainImplementation],
  threadKinds: [
    {
      declaration: compositionContinuationKind,
      config: Config,
      continuation(input) {
        calls += 1;
        const decision = {
          type: "continue",
          plan: decidePlan(input.snapshot.state),
          message: { text: compositionFollowUp(input.observation.resultText) },
        } as const;
        return decodeConfig(input.binding.config).requireApproval
          ? { type: "needs-approval", summary: "Send the proposed follow-up.", decision }
          : decision;
      },
    },
  ],
} satisfies ServerFeaturePlugin;

/** @public Loaded by its Module Federation expose. */
export const runtimeIdentity = {
  FeatureDomainPlan,
  effectGen: Effect.gen,
  calls: () => calls,
};

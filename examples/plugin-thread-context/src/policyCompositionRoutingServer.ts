import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  compositionDomainImplementation,
  decidePlan,
  compositionRoutingIdentity,
  compositionRoutingKind,
  compositionTask,
} from "./policyCompositionMetadata.ts";

let calls = 0;

/** @public Loaded by its Module Federation expose. */
export const featurePlugin = {
  ...compositionRoutingIdentity,
  target: "node",
  activate: Effect.succeed([]),
  domains: [compositionDomainImplementation],
  threadKinds: [
    {
      declaration: compositionRoutingKind,
      config: Schema.Struct({}),
      routing(input) {
        calls += 1;
        return {
          type: "needs-approval",
          summary: "Create a review child for this request.",
          plan: decidePlan(input.snapshot.state, [
            {
              type: "related-work.create",
              key: "review",
              initialExecutionKey: "initial",
              task: compositionTask(input.command.text),
            },
          ]),
        };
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

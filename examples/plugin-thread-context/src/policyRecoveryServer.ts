import type { FeatureDomainPlan, FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  policyRecoveryDomain,
  policyRecoveryFollowUp,
  policyRecoveryIdentity,
  policyRecoveryKind,
  policyRecoveryPrompts,
  policyRecoverySummary,
  policyRecoveryTask,
} from "./policyRecoveryMetadata.ts";

const State = Schema.Struct({ reviews: Schema.Int });
const decodeState = Schema.decodeUnknownSync(State);

export const featurePlugin = {
  ...policyRecoveryIdentity,
  target: "node",
  activate: Effect.succeed([]),
  domains: [
    {
      declaration: policyRecoveryDomain,
      state: State,
      initialState: { reviews: 0 },
      commands: [],
      events: [],
      tasks: [],
    },
  ],
  threadKinds: [
    {
      declaration: policyRecoveryKind,
      config: Schema.Struct({}),
      routing(input) {
        const { reviews } = decodeState(input.snapshot.state);
        const { text } = input.command;
        const plan = (intents: ReadonlyArray<FeatureHostIntent>): FeatureDomainPlan => ({
          state: { reviews: reviews + intents.length },
          events: [],
          intents: [...intents],
          jobs: [],
          result: {},
        });
        const create: FeatureHostIntent = {
          type: "related-work.create",
          key: "review",
          initialExecutionKey: "initial",
          task: policyRecoveryTask(text),
        };
        // The child's completion wakes this thread too and must not start another review.
        if (input.source?.createdBy !== "user") return { type: "augment", plan: plan([]) };
        if (text === policyRecoveryPrompts.delegate)
          return { type: "augment", plan: plan([create]) };
        // The host starts a child only under an active run, so a queued send proposes no work.
        if (text === policyRecoveryPrompts.propose)
          return {
            type: "needs-approval",
            summary: policyRecoverySummary,
            plan: plan(input.parent.status === "queued" ? [] : [create]),
          };
        if (text !== policyRecoveryPrompts.enqueue) return { type: "augment", plan: plan([]) };
        const work = input.relatedWork?.find((entry) => entry.target.key === "review");
        if (work === undefined) return { type: "refused", reason: "invalid-request" };
        return {
          type: "augment",
          plan: plan([
            {
              type: "related-work.enqueue",
              target: work.target,
              key: "follow-up",
              text: policyRecoveryFollowUp,
            },
          ]),
        };
      },
    },
  ],
} satisfies ServerFeaturePlugin;

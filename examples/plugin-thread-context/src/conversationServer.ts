import type { FeatureDomainPlan, FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  conversationFollowUp,
  conversationPrompts,
  conversationSummary,
  conversationTask,
  conversationDomain,
  conversationIdentity,
  conversationKind,
} from "./conversationMetadata.ts";

const State = Schema.Struct({ proposing: Schema.Boolean });
const decodeState = Schema.decodeUnknownSync(State);
const plan = (
  proposing: boolean,
  intents: ReadonlyArray<FeatureHostIntent> = [],
): FeatureDomainPlan => ({
  state: { proposing },
  events: [],
  intents: [...intents],
  jobs: [],
  result: {},
});

export const featurePlugin = {
  ...conversationIdentity,
  target: "node",
  activate: Effect.succeed([]),
  domains: [
    {
      declaration: conversationDomain,
      state: State,
      initialState: { proposing: false },
      commands: [],
      events: [],
      tasks: [],
    },
  ],
  threadKinds: [
    {
      declaration: conversationKind,
      config: Schema.Struct({}),
      routing(input) {
        // The child's completion is also routed here and must not start another review.
        const text = input.source?.createdBy === "user" ? input.command.text : undefined;
        return {
          type: "augment",
          plan: plan(
            text === conversationPrompts.followUp,
            text === conversationPrompts.delegate
              ? [
                  {
                    type: "related-work.create",
                    key: "review",
                    initialExecutionKey: "initial",
                    task: conversationTask,
                  },
                ]
              : [],
          ),
        };
      },
      continuation(input) {
        const { proposing } = decodeState(input.snapshot.state);
        if (!proposing) return { type: "complete", plan: plan(false) };
        return {
          type: "needs-approval",
          summary: conversationSummary,
          decision: {
            type: "continue",
            plan: plan(true),
            message: { text: conversationFollowUp },
          },
        };
      },
    },
  ],
} satisfies ServerFeaturePlugin;

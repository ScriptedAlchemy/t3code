import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import {
  FeatureThreadContinuationInput,
  type FeatureThreadContinuationReadyDecision,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ThreadContinuationConfig,
  ThreadContinuationEvent,
  ThreadContinuationRoutedEvent,
  ThreadContinuationState,
  threadContinuationDeclaration,
  threadContinuationDomain,
  threadContinuationIdentity,
} from "./threadContinuationMetadata.ts";

const decodeConfig = Schema.decodeUnknownSync(ThreadContinuationConfig);
const decodeState = Schema.decodeUnknownSync(ThreadContinuationState);
let routingInvocations = 0;
let continuationInvocations = 0;
export const policyInvocations = () => ({
  routing: routingInvocations,
  continuation: continuationInvocations,
});

export const featurePlugin = {
  ...threadContinuationIdentity,
  target: "node",
  domains: [
    {
      declaration: threadContinuationDomain,
      state: ThreadContinuationState,
      initialState: { routed: 0, continued: 0, completed: 0 },
      commands: [],
      events: [
        { localId: "observed", version: 1, payload: ThreadContinuationEvent },
        { localId: "routed", version: 1, payload: ThreadContinuationRoutedEvent },
      ],
      tasks: [],
    },
  ],
  threadKinds: [
    {
      declaration: threadContinuationDeclaration,
      config: ThreadContinuationConfig,
      routing: (input) => {
        routingInvocations++;
        const state = decodeState(input.snapshot.state);
        return {
          type: "augment",
          plan: {
            state: { ...state, routed: state.routed + 1 },
            events: [
              { localId: "routed", version: 1, payload: { commandId: input.command.commandId } },
            ],
            intents: [],
            jobs: [],
            result: null,
          },
        };
      },
      continuation: (input) => {
        continuationInvocations++;
        const config = decodeConfig(input.binding.config);
        const state = decodeState(input.snapshot.state);
        const shouldContinue = input.observation.lineage.depth < config.followups;
        const action = shouldContinue ? "continue" : "complete";
        const plan: FeatureDomainPlan = {
          state: {
            ...state,
            continued: state.continued + (shouldContinue ? 1 : 0),
            completed: state.completed + (shouldContinue ? 0 : 1),
          },
          events: [
            {
              localId: "observed",
              version: 1,
              payload: {
                observationId: input.observation.observationId,
                sourceRunId: input.observation.runId,
                depth: input.observation.lineage.depth,
                action,
              },
            },
          ],
          intents: [],
          jobs: [],
          result: { action },
        };
        const decision: FeatureThreadContinuationReadyDecision = shouldContinue
          ? {
              type: "continue",
              plan,
              message: {
                text: `Review the previous result and complete the next step: ${input.observation.resultText.slice(0, 16_000)}`.trim(),
              },
            }
          : { type: "complete", plan };
        return config.requireApproval === true
          ? {
              type: "needs-approval",
              summary: "Review the captured continuation decision.",
              decision,
            }
          : decision;
      },
    },
  ],
  activate: Effect.succeed([]),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureThreadContinuationInput,
  FeatureDomainPlan,
  effectGen: Effect.gen,
};

import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import { FeatureThreadContinuationInput } from "@t3tools/plugin-api/feature-thread-policy";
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
        if (input.observation.status === "failed")
          return { type: "refused", reason: "unsupported" };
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
        return shouldContinue
          ? {
              type: "continue",
              plan,
              message: {
                text: "Review the previous result and complete the next step.",
              },
            }
          : { type: "complete", plan };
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

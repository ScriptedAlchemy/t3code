import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import { FeatureThreadRoutingInput } from "@t3tools/plugin-api/feature-thread-policy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ThreadRoutedEvent,
  ThreadRoutingConfig,
  ThreadRoutingState,
  threadRoutingDeclaration,
  threadRoutingDomain,
  threadRoutingIdentity,
} from "./threadRoutingMetadata.ts";

const decodeConfig = Schema.decodeUnknownSync(ThreadRoutingConfig);
const decodeState = Schema.decodeUnknownSync(ThreadRoutingState);

export const featurePlugin = {
  ...threadRoutingIdentity,
  target: "node",
  domains: [
    {
      declaration: threadRoutingDomain,
      state: ThreadRoutingState,
      initialState: { routed: 0 },
      commands: [],
      events: [{ localId: "routed", version: 1, payload: ThreadRoutedEvent }],
      tasks: [],
    },
  ],
  threadKinds: [
    {
      declaration: threadRoutingDeclaration,
      config: ThreadRoutingConfig,
      routing: (input) => {
        if (input.command.text === "/refuse") return { type: "refused", reason: "unsupported" };
        const config = decodeConfig(input.binding.config);
        const state = decodeState(input.snapshot.state);
        const count = state.routed + 1;
        return {
          type: "augment",
          plan: {
            state: { routed: count },
            events: [
              {
                localId: "routed",
                version: 1,
                payload: {
                  commandId: input.command.commandId,
                  parentRunId: input.parent.runId,
                  count,
                },
              },
            ],
            intents: [
              { type: "notice.publish", text: `Federated routing accepted request ${count}.` },
              ...(config.delegate && input.parent.nodeId !== null
                ? [
                    {
                      type: "related-work.create" as const,
                      key: "review",
                      title: "Federated review",
                      task: `Review the parent request: ${input.command.text.slice(0, 16_000)}`,
                    },
                  ]
                : []),
            ],
            jobs: [],
            result: { count },
          },
        };
      },
    },
  ],
  activate: Effect.succeed([]),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureThreadRoutingInput,
  FeatureDomainPlan,
  effectGen: Effect.gen,
};

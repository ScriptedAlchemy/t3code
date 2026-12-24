import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import { FeatureThreadRoutingInput } from "@t3tools/plugin-api/feature-thread-policy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { reviewPolicy, routingDomain, routingPluginId } from "./threadRoutingMetadata.ts";

const State = Schema.Struct({ reviews: Schema.Int });
const decodeState = Schema.decodeUnknownSync(State);
const Routed = Schema.Struct({ runId: Schema.String, releaseId: Schema.String });

export const reviewPlugin = (releaseId: string): ServerFeaturePlugin => ({
  pluginId: routingPluginId,
  releaseId,
  hostApiVersion: "1",
  target: "node",
  activate: Effect.succeed([]),
  domains: [
    {
      declaration: routingDomain,
      state: State,
      initialState: { reviews: 0 },
      commands: [],
      events: [{ ...routingDomain.events[0], payload: Routed }],
      tasks: [],
    },
  ],
  threadKinds: [
    {
      declaration: reviewPolicy,
      config: Schema.Struct({}),
      routing(input) {
        if (input.command.text === "/refuse") return { type: "refused", reason: "unsupported" };
        const { runId, nodeId, status } = input.parent;
        const delegate =
          nodeId !== null && status === "starting" && input.source?.createdBy === "user";
        const [, unkeyed, replacement] =
          /^\/replace(-unkeyed)? (.+)$/su.exec(input.command.text) ?? [];
        const request = replacement ?? input.command.text;
        const reviews = decodeState(input.snapshot.state).reviews + (delegate ? 1 : 0);
        const plan: FeatureDomainPlan = {
          state: { reviews },
          events: [{ ...routingDomain.events[0], payload: { runId, releaseId } }],
          intents: delegate
            ? [
                {
                  type: "related-work.create",
                  key: "review",
                  ...(unkeyed === undefined ? { initialExecutionKey: "initial" } : {}),
                  task: `Review this request: ${request.slice(0, 16_000)}`.trim(),
                },
              ]
            : [],
          jobs: [],
          result: { reviews },
        };
        return { type: replacement === undefined ? "augment" : "replace", plan };
      },
    },
  ],
});

export const featurePlugin = reviewPlugin("thread-routing-v1");
export const runtimeIdentity = {
  FeatureThreadRoutingInput,
  FeatureDomainPlan,
  effectGen: Effect.gen,
};

import { FeatureDomainPlan, type FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import {
  FeatureThreadRelatedWorkSnapshot,
  FeatureThreadRoutingInput,
} from "@t3tools/plugin-api/feature-thread-policy";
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
let routingInvocationCount = 0;

/** Observes the emitted conformance fixture without affecting any routing result. */
export const routingInvocations = () => routingInvocationCount;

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
        routingInvocationCount++;
        const userRequest = input.source?.createdBy === "user";
        if (userRequest && input.command.text === "/refuse")
          return { type: "refused", reason: "unsupported" };
        const config = decodeConfig(input.binding.config);
        const state = decodeState(input.snapshot.state);
        const count = state.routed + 1;
        const { status, nodeId } = input.parent;
        const work = input.relatedWork?.find((entry) => entry.target.key === "review");
        let relatedWork: FeatureHostIntent[] = [];
        if (userRequest && input.command.text === "test-enqueue") {
          if (work === undefined) return { type: "refused", reason: "invalid-request" };
          relatedWork = [
            {
              type: "related-work.enqueue",
              target: work.target,
              key: "follow-up",
              text: "Review the follow-up through the same owned child.",
            },
          ];
        } else if (userRequest && input.command.text === "test-cancel") {
          const execution = work?.executions.find((entry) => entry.key === "follow-up");
          if (work === undefined || execution === undefined)
            return { type: "refused", reason: "invalid-request" };
          relatedWork = [
            {
              type: "related-work.cancel",
              target: work.target,
              key: execution.key,
              runId: execution.runId,
            },
          ];
        } else if (
          userRequest &&
          (input.command.text === "test-interrupt" ||
            input.command.text === "test-interrupt-initial")
        ) {
          const key = input.command.text === "test-interrupt-initial" ? "initial" : "follow-up";
          const execution = work?.executions.find((entry) => entry.key === key);
          if (work === undefined || execution?.active === undefined)
            return { type: "refused", reason: "invalid-request" };
          relatedWork = [
            {
              type: "related-work.interrupt",
              target: work.target,
              key: execution.key,
              runId: execution.runId,
              ...execution.active,
            },
          ];
        } else if (userRequest && config.delegate && nodeId !== null && status !== "queued") {
          relatedWork = [
            {
              type: "related-work.create",
              key: "review",
              initialExecutionKey: "initial",
              title: "Federated review",
              task: `Review the parent request: ${input.command.text.slice(0, 16_000)}`,
            },
          ];
        }
        const plan = {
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
            ...relatedWork,
          ],
          jobs: [],
          result: { count },
        } satisfies FeatureDomainPlan;
        if (
          userRequest &&
          input.command.text === "test-replace" &&
          relatedWork[0]?.type === "related-work.create"
        )
          return { type: "replace", plan };
        return userRequest && input.command.text === "test-approval"
          ? {
              type: "needs-approval",
              summary:
                relatedWork.length > 0
                  ? "Create a review child for this request."
                  : "Approve this request.",
              plan,
            }
          : { type: "augment", plan };
      },
    },
  ],
  activate: Effect.succeed([]),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureThreadRoutingInput,
  FeatureThreadRelatedWorkSnapshot,
  FeatureDomainPlan,
  effectGen: Effect.gen,
};

import {
  FeatureThreadRelatedWorkSnapshot,
  FeatureThreadRoutingInput,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as Schema from "effect/Schema";
import { assert, expect, it } from "vite-plus/test";

import {
  threadRoutingDeclaration,
  threadRoutingDomain,
  threadRoutingIdentity,
} from "./threadRoutingMetadata.ts";
import { featurePlugin } from "./threadRoutingServer.ts";

const decodeRoutingInput = Schema.decodeUnknownSync(FeatureThreadRoutingInput);
const decodeRelatedWork = Schema.decodeSync(FeatureThreadRelatedWorkSnapshot);

function routingInput(text: string, state: unknown = { routed: 0 }) {
  return decodeRoutingInput({
    phase: "after-message-plan",
    binding: {
      kind: {
        pluginId: threadRoutingIdentity.pluginId,
        localId: threadRoutingDeclaration.localId,
        contractVersion: threadRoutingDeclaration.contractVersion,
      },
      configVersion: 1,
      config: { delegate: true },
      revision: 1,
    },
    command: { commandId: `command:${text}`, messageId: `message:${text}`, text },
    parent: { threadId: "thread", runId: `run:${text}`, nodeId: `node:${text}`, status: "running" },
    snapshot: {
      pluginId: threadRoutingIdentity.pluginId,
      domainId: threadRoutingDomain.localId,
      scope: { environmentId: "environment", projectId: "project", threadId: "thread" },
      stateVersion: 1,
      revision: 1,
      state,
      relations: [],
    },
    relatedWork: [],
    revisions: [{ threadId: "thread", revision: 1 }],
    logicalTime: "2026-12-01T00:00:00.000Z",
    allocatedIds: [],
  });
}

it("bounds automatic review delegation after an approved request across completion wakes", () => {
  const route = featurePlugin.threadKinds[0]!.routing;
  const proposal = route(routingInput("test-approval"));
  assert(proposal.type === "needs-approval");
  expect(proposal.plan.intents.filter((intent) => intent.type === "related-work.create")).toEqual([
    {
      type: "related-work.create",
      key: "review",
      initialExecutionKey: "initial",
      title: "Federated review",
      task: "Review the parent request: test-approval",
    },
  ]);

  let state = proposal.plan.state;
  for (const text of ["The delegated review completed.", "Resume the parent after recovery."]) {
    const completion = route(routingInput(text, state));
    assert(completion.type === "augment");
    expect(
      completion.plan.intents.filter((intent) => intent.type.startsWith("related-work.")),
    ).toEqual([]);
    state = completion.plan.state;
  }
});

it("keeps explicit controls for the existing owned review after automatic delegation is spent", () => {
  const target = {
    parentRunId: "source-run",
    taskId: "review-task",
    childThreadId: "review-thread",
    key: "review",
  };
  const active = {
    attemptId: "followup-attempt",
    providerThreadId: "followup-provider-thread",
    providerTurnId: "followup-provider-turn",
  };
  const relatedWork = decodeRelatedWork([
    {
      target,
      status: "running",
      executions: [
        {
          key: "follow-up",
          runId: "followup-run",
          messageId: "followup-message",
          status: "running",
          active,
        },
      ],
    },
  ]);
  const route = featurePlugin.threadKinds[0]!.routing;
  for (const [text, intent] of [
    [
      "test-enqueue",
      {
        type: "related-work.enqueue",
        target,
        key: "follow-up",
        text: "Review the follow-up through the same owned child.",
      },
    ],
    [
      "test-cancel",
      { type: "related-work.cancel", target, key: "follow-up", runId: "followup-run" },
    ],
    [
      "test-interrupt",
      {
        type: "related-work.interrupt",
        target,
        key: "follow-up",
        runId: "followup-run",
        ...active,
      },
    ],
  ] as const) {
    const input = routingInput(text, { routed: 4 });
    const decision = route({ ...input, relatedWork });
    assert(decision.type === "augment");
    expect(
      decision.plan.intents.filter((intent) => intent.type.startsWith("related-work.")),
    ).toEqual([intent]);
    expect(route(input)).toEqual({ type: "refused", reason: "invalid-request" });
  }
});

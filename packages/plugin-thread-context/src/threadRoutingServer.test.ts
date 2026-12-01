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
  expect(
    proposal.plan.intents.filter((intent) => intent.type === "related-work.create"),
  ).toHaveLength(1);

  let state = proposal.plan.state;
  for (const text of ["The delegated review completed.", "Resume the parent after recovery."]) {
    const completion = route(routingInput(text, state));
    assert(completion.type === "augment");
    expect(
      completion.plan.intents.filter((intent) => intent.type.startsWith("related-work.")),
    ).toEqual([]);
    expect(completion.plan.events).toHaveLength(1);
    expect(completion.plan.intents).toHaveLength(1);
    expect(completion.plan.intents[0]?.type).toBe("notice.publish");
    state = completion.plan.state;
  }
  expect(state).toEqual({ routed: 3 });
});

it("keeps explicit controls for the existing owned review after automatic delegation is spent", () => {
  const relatedWork = decodeRelatedWork([
    {
      target: {
        parentRunId: "source-run",
        taskId: "review-task",
        childThreadId: "review-thread",
        key: "review",
      },
      status: "running",
      executions: [
        {
          key: "follow-up",
          runId: "followup-run",
          messageId: "followup-message",
          status: "running",
          active: {
            attemptId: "followup-attempt",
            providerThreadId: "followup-provider-thread",
            providerTurnId: "followup-provider-turn",
          },
        },
      ],
    },
  ]);
  for (const [text, type] of [
    ["test-enqueue", "related-work.enqueue"],
    ["test-cancel", "related-work.cancel"],
    ["test-interrupt", "related-work.interrupt"],
  ] as const) {
    const decision = featurePlugin.threadKinds[0]!.routing({
      ...routingInput(text, { routed: 4 }),
      relatedWork,
    });
    assert(decision.type === "augment");
    expect(
      decision.plan.intents.filter((intent) => intent.type.startsWith("related-work.")),
    ).toEqual([expect.objectContaining({ type, target: relatedWork[0]!.target })]);
  }
});

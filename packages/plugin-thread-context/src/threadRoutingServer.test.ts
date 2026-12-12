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

function routingInput(
  text: string,
  state: unknown = { routed: 0 },
  source: FeatureThreadRoutingInput["source"] = { createdBy: "user", creationSource: "web" },
) {
  return decodeRoutingInput({
    phase: "after-message-plan",
    ...(source === undefined ? {} : { source }),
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
    const completion = route(
      routingInput(text, state, { createdBy: "agent", creationSource: "server" }),
    );
    assert(completion.type === "augment");
    expect(
      completion.plan.intents.filter((intent) => intent.type.startsWith("related-work.")),
    ).toEqual([]);
    state = completion.plan.state;
  }
});

it("allows another human request after a delegated completion without reopening its child", () => {
  const route = featurePlugin.threadKinds[0]!.routing;
  const next = route(routingInput("Review another request.", { routed: 4 }));
  assert(next.type === "augment");
  expect(next.plan.state).toEqual({ routed: 5 });
  expect(next.plan.intents.filter((intent) => intent.type === "related-work.create")).toHaveLength(
    1,
  );
});

it("does not treat agent or system text as a new human routing command", () => {
  const route = featurePlugin.threadKinds[0]!.routing;
  for (const createdBy of ["agent", "system"] as const) {
    for (const text of [
      "test-approval",
      "test-replace",
      "/refuse",
      "test-enqueue",
      "test-cancel",
      "test-interrupt",
      "test-interrupt-initial",
    ]) {
      const result = route(
        routingInput(text, { routed: 0 }, { createdBy, creationSource: "server" }),
      );
      assert(result.type === "augment");
      expect(
        result.plan.intents.filter((intent) => intent.type.startsWith("related-work.")),
      ).toEqual([]);
    }
  }
});

it("never infers human authorship from an older request without source metadata", () => {
  const { source: _source, ...legacy } = routingInput("test-approval");
  const result = featurePlugin.threadKinds[0]!.routing(legacy);
  assert(result.type === "augment");
  expect(result.plan.intents.filter((intent) => intent.type.startsWith("related-work."))).toEqual(
    [],
  );
});

it("keeps explicit human controls for the existing owned review after earlier requests", () => {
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

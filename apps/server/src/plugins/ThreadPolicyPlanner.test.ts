import { describe, expect, it } from "@effect/vitest";
import { RunId, ThreadId, type ThreadPolicyBinding } from "@t3tools/contracts";
import { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import * as Schema from "effect/Schema";

import { prepareRelatedWork } from "./ThreadPolicyPlanner.ts";

const binding: ThreadPolicyBinding = {
  kind: { pluginId: "fixture.policy", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: {},
  revision: 1,
};
const input = {
  binding,
  domainId: "review",
  threadId: ThreadId.make("policy-parent"),
  parentRunId: RunId.make("policy-parent-run"),
  intents: [{ type: "related-work.create", key: "review", task: "Review this change." }] as const,
  subagents: [],
};

describe("thread policy related-work planning", () => {
  it("keeps command identities stable for a work episode and separates parent runs and bindings", () => {
    const first = prepareRelatedWork(input)[0]!;
    expect(prepareRelatedWork(input)[0]!.commandId).toBe(first.commandId);
    expect(first.owner).toEqual({
      pluginId: binding.kind.pluginId,
      domainId: input.domainId,
      kindLocalId: binding.kind.localId,
      kindContractVersion: binding.kind.contractVersion,
      bindingRevision: 1,
      key: "review",
    });
    const variants = [
      { ...input, parentRunId: RunId.make("other-run") },
      { ...input, binding: { ...binding, revision: 2 } },
      { ...input, domainId: "other-domain" },
      { ...input, threadId: ThreadId.make("other-parent") },
    ].map((variant) => prepareRelatedWork(variant)[0]!.commandId);
    expect(new Set([first.commandId, ...variants]).size).toBe(variants.length + 1);
  });

  it("rejects duplicate keys only for the exact owned parent episode", () => {
    const task = {
      threadId: input.threadId,
      runId: input.parentRunId,
      origin: "app_owned" as const,
      policyOwnership: {
        pluginId: "fixture.policy",
        domainId: "review",
        kindLocalId: "review",
        kindContractVersion: "1",
        bindingRevision: 1,
        key: "review",
      },
    };
    expect(() =>
      prepareRelatedWork({ ...input, intents: [...input.intents, ...input.intents] }),
    ).toThrow();
    expect(() => prepareRelatedWork({ ...input, subagents: [task] })).toThrow();
    expect(
      prepareRelatedWork({ ...input, subagents: [{ ...task, runId: RunId.make("older-run") }] }),
    ).toHaveLength(1);
    expect(
      prepareRelatedWork({
        ...input,
        subagents: [
          { ...task, policyOwnership: { ...task.policyOwnership, pluginId: "another.plugin" } },
        ],
      }),
    ).toHaveLength(1);
  });

  it("admits only the bounded creation intent and refuses unimplemented work actions", () => {
    const decode = Schema.decodeUnknownSync(FeatureHostIntent);
    expect(decode(input.intents[0])).toEqual(input.intents[0]);
    expect(() => decode({ ...input.intents[0], task: " " })).toThrow();
    expect(() => decode({ ...input.intents[0], task: "x".repeat(65_537) })).toThrow();
    expect(() =>
      decode({ type: "related-work.enqueue", key: "review", text: "More work" }),
    ).toThrow();
    expect(() => decode({ type: "related-work.cancel", key: "review" })).toThrow();
  });
});

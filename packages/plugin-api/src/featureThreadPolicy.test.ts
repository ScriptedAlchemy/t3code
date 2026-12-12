import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decodeFeaturePluginSelection, type FeaturePluginRelease } from "./featureRelease.ts";
import { validateServerFeaturePluginIdentity } from "./featureServer.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import { FeatureHostIntent } from "./featureDomain.ts";
import {
  FeatureThreadContinuationDecision,
  FeatureThreadRoutingDecision,
  FeatureThreadRelatedWorkSnapshot,
  validateFeatureThreadKindImplementation,
  type FeatureThreadKindDeclaration,
} from "./featureThreadPolicy.ts";

const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "builtin", localId: "chat", contractVersion: "1" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
};
const release: FeaturePluginRelease = {
  format: 7,
  pluginId: "example/thread-kinds",
  releaseId: "thread-kinds-v1",
  ...featureHostCompatibility,
  operations: [],
  contributions: [],
  threadKinds: [declaration],
  artifacts: {
    node: { entry: "https://example.com/thread-kinds/mf-manifest.json", expose: "./feature" },
  },
};
const implementation = {
  declaration,
  config: Schema.Struct({ label: Schema.String }),
};
const selection = (entry: unknown) => ({ format: 1, plugins: [{ enabled: true, release: entry }] });
const decodeContinuationDecision = Schema.decodeUnknownSync(FeatureThreadContinuationDecision, {
  onExcessProperty: "error",
});

describe("feature thread kind admission", () => {
  it("preserves existing thread kind declarations through service-capable releases", () => {
    for (const format of [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]) {
      const entry = { ...release, format };
      expect(decodeFeaturePluginSelection(selection(entry)).plugins[0]?.release).toEqual(entry);
    }
  });
  it("admits a bounded routing proposal without plugin approval authority", () => {
    const decode = Schema.decodeUnknownSync(FeatureThreadRoutingDecision, {
      onExcessProperty: "error",
    });
    const plan = { state: {}, events: [], intents: [], jobs: [], result: null };
    const decision = { type: "needs-approval", summary: "Create a review task.", plan };
    expect(decode(decision)).toEqual(decision);
    expect(decode({ ...decision, summary: "x".repeat(1000) })).toEqual({
      ...decision,
      summary: "x".repeat(1000),
    });
    for (const invalid of [
      { ...decision, summary: "" },
      { ...decision, summary: " untrimmed " },
      { ...decision, summary: "x".repeat(1001) },
      { ...decision, approved: true },
      { ...decision, principal: "user" },
      { ...decision, expiresAt: "2099-01-01T00:00:00.000Z" },
      { ...decision, digest: "chosen-digest" },
    ])
      expect(() => decode(invalid)).toThrow();
    expect(() => decodeContinuationDecision(decision)).toThrow();
  });
  it("validates direct and proposed replacements against the owned child contract", () => {
    const decode = Schema.decodeUnknownSync(FeatureThreadRoutingDecision, {
      onExcessProperty: "error",
    });
    const child = {
      type: "related-work.create",
      key: "work",
      initialExecutionKey: "first",
      task: "Review.",
    };
    const plan = { state: {}, events: [], jobs: [], intents: [child], result: null };
    const proposal = {
      type: "needs-approval",
      replacement: true,
      summary: "Route to reviewer.",
      plan,
    };
    expect(decode({ type: "replace", plan })).toEqual({ type: "replace", plan });
    expect(decode(proposal)).toEqual(proposal);
    for (const intents of [
      [],
      [{ ...child, initialExecutionKey: undefined }],
      [child, child],
      [
        child,
        {
          type: "related-work.cancel",
          key: "other",
          runId: "run",
          target: { parentRunId: "parent", childThreadId: "child", taskId: "task", key: "work" },
        },
      ],
    ]) {
      expect(() => decode({ type: "replace", plan: { ...plan, intents } })).toThrow();
      expect(() => decode({ ...proposal, plan: { ...plan, intents } })).toThrow();
    }
    expect(() => decode({ ...proposal, replacement: false })).toThrow();
  });
  it("captures one bounded ready continuation without granting approval authority", () => {
    const plan = { state: {}, events: [], intents: [], jobs: [], result: null };
    for (const ready of [
      { type: "complete", plan },
      { type: "continue", plan, message: { text: "Review the result." } },
    ]) {
      const proposal = {
        type: "needs-approval",
        summary: "Review before continuing.",
        decision: ready,
      };
      expect(decodeContinuationDecision(ready)).toEqual(ready);
      expect(decodeContinuationDecision(proposal)).toEqual(proposal);
      expect(decodeContinuationDecision({ ...proposal, summary: "x".repeat(1000) })).toEqual({
        ...proposal,
        summary: "x".repeat(1000),
      });
      for (const invalid of [
        { ...proposal, summary: "" },
        { ...proposal, summary: " untrimmed " },
        { ...proposal, summary: "x".repeat(1001) },
        { ...proposal, approved: true },
        { ...proposal, principal: "user" },
        { ...proposal, expiresAt: "2099-01-01T00:00:00.000Z" },
        { ...proposal, digest: "chosen-digest" },
        { ...proposal, decision: { type: "refused", reason: "unsupported" } },
        { ...proposal, decision: proposal },
        { ...proposal, decision: { ...ready, commandId: "chosen-command" } },
        { ...proposal, decision: { type: "continue", plan, message: { text: "" } } },
        {
          ...proposal,
          decision: { type: "continue", plan, message: { text: "x".repeat(65_537) } },
        },
        {
          ...proposal,
          decision: { type: "continue", plan, message: { text: "Review.", threadId: "other" } },
        },
      ])
        expect(() => decodeContinuationDecision(invalid)).toThrow();
    }
  });
  it("admits an explicit initial execution key without accepting host ownership fields", () => {
    const decodeIntent = Schema.decodeUnknownSync(FeatureHostIntent, { onExcessProperty: "error" });
    const create = { type: "related-work.create", key: "review", task: "Review the change." };
    const initial = { ...create, initialExecutionKey: "first-review" };
    expect(decodeIntent(create)).toEqual(create);
    expect(decodeIntent(initial)).toEqual(initial);
    for (const invalid of [
      { ...initial, initialExecutionKey: "" },
      { ...initial, initialExecutionKey: "../other" },
      { ...initial, initialExecutionKey: "x".repeat(129) },
      { ...initial, origin: "create" },
      { ...initial, commandId: "chosen-command" },
      { ...initial, policyWork: {} },
    ])
      expect(() => decodeIntent(invalid)).toThrow();
    const target = { parentRunId: "parent", taskId: "task", childThreadId: "child", key: "review" };
    const execution = {
      key: "first-review",
      runId: "initial-run",
      messageId: "initial-message",
      status: "queued",
      origin: "create",
    };
    const decodeWork = Schema.decodeUnknownSync(FeatureThreadRelatedWorkSnapshot, {
      onExcessProperty: "error",
    });
    const work = { target, status: "running", executions: [execution] };
    expect(decodeWork([work])).toEqual([work]);
    expect(() =>
      decodeWork([{ ...work, executions: [{ ...execution, origin: "enqueue" }] }]),
    ).toThrow();
  });
  it("requires the complete active execution identity without admitting provider-session authority", () => {
    const target = { parentRunId: "parent", taskId: "task", childThreadId: "child", key: "review" };
    const active = {
      attemptId: "attempt",
      providerThreadId: "provider-thread",
      providerTurnId: "turn",
    };
    const execution = {
      key: "follow-up",
      runId: "run",
      messageId: "message",
      status: "running",
      active,
    };
    const interrupt = {
      type: "related-work.interrupt",
      target,
      key: execution.key,
      runId: execution.runId,
      ...active,
    };
    const decodeIntent = Schema.decodeUnknownSync(FeatureHostIntent, { onExcessProperty: "error" });
    const decodeWork = Schema.decodeUnknownSync(FeatureThreadRelatedWorkSnapshot, {
      onExcessProperty: "error",
    });
    expect(decodeIntent(interrupt)).toEqual(interrupt);
    expect(decodeWork([{ target, status: "running", executions: [execution] }])).toEqual([
      { target, status: "running", executions: [execution] },
    ]);
    for (const invalid of [
      { ...interrupt, attemptId: undefined },
      { ...interrupt, providerThreadId: undefined },
      { ...interrupt, providerTurnId: undefined },
      { ...interrupt, providerSessionId: "chosen-session" },
      { ...interrupt, requestRuntimeRestart: true },
      { ...interrupt, sourceCommandId: "chosen-command" },
    ])
      expect(() => decodeIntent(invalid)).toThrow();
    expect(() =>
      decodeWork([
        {
          target,
          status: "running",
          executions: [
            { ...execution, active: { ...active, providerSessionId: "hidden-session" } },
          ],
        },
      ]),
    ).toThrow();
  });

  it("bounds owned child snapshots and admits only precise queued-work controls", () => {
    const target = {
      parentRunId: "parent-run",
      taskId: "task",
      childThreadId: "child",
      key: "review",
    };
    const execution = { key: "follow-up", runId: "run", messageId: "message", status: "queued" };
    const work = { target, status: "running", executions: [execution] };
    const decodeWork = Schema.decodeUnknownSync(FeatureThreadRelatedWorkSnapshot, {
      onExcessProperty: "error",
    });
    expect(decodeWork([work])).toEqual([work]);
    expect(() => decodeWork(Array.from({ length: 32 }, () => work))).toThrow();
    expect(() =>
      decodeWork([
        { ...work, executions: Array.from({ length: 128 }, () => execution) },
        { ...work, executions: Array.from({ length: 129 }, () => execution) },
      ]),
    ).toThrow();
    const decodeIntent = Schema.decodeUnknownSync(FeatureHostIntent, { onExcessProperty: "error" });
    const create = { type: "related-work.create", key: "review", task: "Review the change." };
    const enqueue = {
      type: "related-work.enqueue",
      target,
      key: execution.key,
      text: "Review again.",
    };
    const cancel = {
      type: "related-work.cancel",
      target,
      key: execution.key,
      runId: execution.runId,
    };
    expect(decodeIntent(create)).toEqual(create);
    expect(decodeIntent(enqueue)).toEqual(enqueue);
    expect(decodeIntent(cancel)).toEqual(cancel);
    for (const invalid of [
      { ...create, task: " " },
      { ...create, task: "x".repeat(65_537) },
      { ...enqueue, target: { key: "review" } },
      { ...enqueue, target: { ...target, key: "../foreign" } },
      { ...enqueue, text: " " },
      { ...enqueue, text: "x".repeat(65_537) },
      { ...enqueue, runtimeMode: "full-access" },
      { ...enqueue, commandId: "plugin-chosen" },
      { ...cancel, runId: undefined },
      { ...cancel, interruptActive: true },
    ])
      expect(() => decodeIntent(invalid)).toThrow();
  });
  it("admits a Node-only format-7 kind with an exact implementation catalog", () => {
    expect(decodeFeaturePluginSelection(selection(release)).plugins[0]?.release).toEqual(release);
    const featurePlugin = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      threadKinds: [implementation],
      activate: Effect.succeed([]),
    };
    expect(validateServerFeaturePluginIdentity({ featurePlugin }, release).threadKinds).toEqual([
      implementation,
    ]);
    expect(() =>
      validateServerFeaturePluginIdentity(
        {
          featurePlugin: { ...featurePlugin, threadKinds: [] },
        },
        release,
      ),
    ).toThrow();
    expect(() =>
      validateServerFeaturePluginIdentity(
        {
          featurePlugin: { ...featurePlugin, threadKinds: [implementation, implementation] },
        },
        release,
      ),
    ).toThrow();
  });

  it("rejects old formats, duplicate kind identities, and unsupported policy implementations", () => {
    for (const invalid of [
      { ...release, format: 6 },
      { ...release, threadKinds: [declaration, declaration] },
      { ...release, threadKinds: [{ ...declaration, configVersion: 0 }] },
      {
        ...release,
        threadKinds: [
          { ...declaration, routing: { type: "plugin", localId: "route", contractVersion: "1" } },
        ],
      },
      {
        ...release,
        threadKinds: [
          { ...declaration, continuation: { ...declaration.continuation, contractVersion: "2" } },
        ],
      },
    ])
      expect(() => decodeFeaturePluginSelection(selection(invalid))).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...implementation, routing: () => null },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...implementation, declaration: { ...declaration, contractVersion: "2" } },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...implementation, declaration: { ...declaration, configVersion: 2 } },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation({ ...implementation, config: {} }, declaration),
    ).toThrow();
  });

  it("requires format 8 and an exact declared domain for an active routing hook", () => {
    const routing = {
      type: "plugin",
      localId: "review-message",
      contractVersion: "1",
      domainId: "reviews",
    } as const;
    const customDeclaration = { ...declaration, routing };
    const customRelease = {
      ...release,
      format: 8,
      threadKinds: [customDeclaration],
      domains: [{ localId: "reviews", stateVersion: 1, commands: [], events: [], tasks: [] }],
    };
    expect(decodeFeaturePluginSelection(selection(customRelease)).plugins[0]?.release).toEqual(
      customRelease,
    );
    for (const invalid of [
      { ...customRelease, format: 7 },
      { ...customRelease, domains: undefined },
      { ...customRelease, threadKinds: [declaration] },
      {
        ...customRelease,
        threadKinds: [{ ...customDeclaration, routing: { ...routing, domainId: "different" } }],
      },
      { ...customRelease, threadKinds: [{ ...customDeclaration, continuation: routing }] },
    ])
      expect(() => decodeFeaturePluginSelection(selection(invalid))).toThrow();

    const customImplementation = {
      ...implementation,
      declaration: customDeclaration,
      routing: () => ({ type: "refused", reason: "unsupported" }) as const,
    };
    expect(
      validateFeatureThreadKindImplementation(customImplementation, customDeclaration),
    ).toEqual(customImplementation);
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...implementation, declaration: customDeclaration },
        customDeclaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...customImplementation, declaration },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(customImplementation, {
        ...customDeclaration,
        routing: { ...routing, domainId: "different" },
      }),
    ).toThrow();
  });

  it("admits a bounded format-9 continuation with its exact domain and callback", () => {
    const continuation = {
      type: "plugin",
      localId: "review-result",
      contractVersion: "1",
      domainId: "reviews",
      maxContinuations: 3,
    } as const;
    const customDeclaration = { ...declaration, continuation };
    const customRelease = {
      ...release,
      format: 9,
      threadKinds: [customDeclaration],
      domains: [{ localId: "reviews", stateVersion: 1, commands: [], events: [], tasks: [] }],
    };
    expect(decodeFeaturePluginSelection(selection(customRelease)).plugins[0]?.release).toEqual(
      customRelease,
    );
    for (const invalid of [
      { ...customRelease, format: 8 },
      { ...customRelease, domains: undefined },
      { ...customRelease, threadKinds: [declaration] },
      ...[
        { domainId: "different" },
        { maxContinuations: 0 },
        { maxContinuations: 33 },
        { maxContinuations: 1.5 },
        { contractVersion: "2" },
      ].map((change) => ({
        ...customRelease,
        threadKinds: [{ ...customDeclaration, continuation: { ...continuation, ...change } }],
      })),
    ])
      expect(() => decodeFeaturePluginSelection(selection(invalid))).toThrow();

    const customImplementation = {
      ...implementation,
      declaration: customDeclaration,
      continuation: () => ({ type: "refused", reason: "unsupported" }) as const,
    };
    expect(
      validateFeatureThreadKindImplementation(customImplementation, customDeclaration),
    ).toEqual(customImplementation);
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...implementation, declaration: customDeclaration },
        customDeclaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...customImplementation, declaration },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(customImplementation, {
        ...customDeclaration,
        continuation: { ...continuation, maxContinuations: 2 },
      }),
    ).toThrow();
  });

  it("lets continuation decisions request only a bounded same-thread message", () => {
    const decode = Schema.decodeUnknownSync(FeatureThreadContinuationDecision, {
      onExcessProperty: "error",
    });
    const plan = { state: {}, events: [], intents: [], jobs: [], result: null };
    expect(decode({ type: "complete", plan })).toEqual({ type: "complete", plan });
    const decision = { type: "continue", plan, message: { text: "Review the next result." } };
    expect(decode(decision)).toEqual(decision);
    for (const invalid of [
      { ...decision, message: { text: "" } },
      { ...decision, message: { text: " follow up " } },
      { ...decision, message: { text: "x".repeat(65_537) } },
      { ...decision, message: { ...decision.message, threadId: "another-thread" } },
      { ...decision, message: { ...decision.message, commandId: "plugin-chosen-command" } },
      { ...decision, message: { ...decision.message, runtimeMode: "full-access" } },
      { ...decision, maxContinuations: 32 },
      { type: "dispatch", command: { type: "thread.delete" } },
    ])
      expect(() => decode(invalid)).toThrow();
  });
});

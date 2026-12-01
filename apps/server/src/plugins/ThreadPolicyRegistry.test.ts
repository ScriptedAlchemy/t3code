import { describe, expect, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ThreadPolicyBinding,
  type ThreadPolicyWorkOwner,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  validateFeatureThreadKindImplementation,
  type FeatureThreadContinuationInput,
  type FeatureThreadContinuationRequest,
  type FeatureThreadKindDeclaration,
  FeatureThreadRoutingInput,
  type FeatureThreadRoutingRequest,
  type FeatureThreadRelatedWorkSnapshot,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Scope from "effect/Scope";

import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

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
  releaseId: "kinds-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  threadKinds: [declaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
};
const binding: ThreadPolicyBinding = {
  kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: { label: "Review" },
  revision: 3,
};

const harness = Effect.fn("ThreadPolicyRegistry.test.harness")(function* () {
  const services = yield* Layer.build(ThreadPolicyRegistry.layer.pipe(Layer.fresh));
  const registry = Context.get(services, ThreadPolicyRegistry.ThreadPolicyRegistry);
  yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
  yield* registry.finish;
  return registry;
});

const install = Effect.fn("ThreadPolicyRegistry.test.install")(function* (
  registry: ThreadPolicyRegistry.ThreadPolicyRegistry["Service"],
  generation: string,
  config: Schema.Codec<unknown, unknown> = Schema.Struct({ label: Schema.String }),
) {
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation,
      implementation: { declaration, config },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  return scope;
});

const routingRequest = (): FeatureThreadRoutingRequest => ({
  phase: "after-message-plan",
  command: {
    commandId: CommandId.make("routing-command"),
    messageId: MessageId.make("routing-message"),
    text: "Review this change.",
  },
  parent: {
    threadId: ThreadId.make("routing-thread"),
    runId: RunId.make("routing-run"),
    nodeId: NodeId.make("routing-node"),
    status: "running",
  },
  snapshot: {
    pluginId: release.pluginId,
    domainId: "reviews",
    scope: {
      environmentId: EnvironmentId.make("routing-environment"),
      projectId: ProjectId.make("routing-project"),
      threadId: ThreadId.make("routing-thread"),
    },
    stateVersion: 1,
    revision: 0,
    state: { routed: 0 },
    relations: [],
  },
  revisions: [{ threadId: ThreadId.make("routing-thread"), revision: 5 }],
  logicalTime: "2026-11-30T00:00:00.000Z",
  allocatedIds: ["routing-owned-work"],
});

const augment = () => ({
  type: "augment" as const,
  plan: { state: { routed: 1 }, events: [], intents: [], jobs: [], result: null },
});

const routingHarness = Effect.fn("ThreadPolicyRegistry.test.routingHarness")(function* (
  routing: (input: FeatureThreadRoutingInput) => unknown,
  isCurrent: () => boolean = () => true,
  format: FeaturePluginRelease["format"] = 8,
) {
  const services = yield* Layer.build(ThreadPolicyRegistry.layer.pipe(Layer.fresh));
  const registry = Context.get(services, ThreadPolicyRegistry.ThreadPolicyRegistry);
  const customDeclaration: FeatureThreadKindDeclaration = {
    ...declaration,
    routing: {
      type: "plugin",
      localId: "review-message",
      contractVersion: "1",
      domainId: "reviews",
    },
  };
  const implementation = validateFeatureThreadKindImplementation(
    { declaration: customDeclaration, config: Schema.Struct({ label: Schema.String }), routing },
    customDeclaration,
  );
  yield* registry.configure({
    format: 1,
    plugins: [
      {
        enabled: true,
        release: {
          ...release,
          format,
          threadKinds: [customDeclaration],
          domains: [{ localId: "reviews", stateVersion: 1, commands: [], events: [], tasks: [] }],
        },
      },
    ],
  });
  yield* registry.finish;
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "routing-generation",
      implementation,
      isCurrent,
    })
    .pipe(Scope.provide(scope));
  const pin = yield* registry.resolve(binding);
  return { registry, scope, pin };
});

const continuationRequest = (): FeatureThreadContinuationRequest => {
  const request = routingRequest();
  return {
    phase: "after-run-settled",
    observation: {
      phase: "run-terminal",
      observationId: "continuation-observation",
      sourceEventId: EventId.make("terminal-event"),
      sourceSequence: 12,
      threadId: request.parent.threadId,
      runId: request.parent.runId,
      attemptId: null,
      checkpointId: null,
      occurredAt: request.logicalTime,
      status: "completed",
      resultText: "A result to review.",
      resultTruncated: false,
      lineage: {
        binding: {
          kind: binding.kind,
          configVersion: binding.configVersion,
          revision: binding.revision,
        },
        handler: { localId: "review-result", contractVersion: "1", domainId: "reviews" },
        originRunId: request.parent.runId,
        depth: 0,
        maxContinuations: 3,
      },
    },
    snapshot: request.snapshot,
    revisions: request.revisions,
    logicalTime: request.logicalTime,
    allocatedIds: ["continuation-followup"],
  };
};

const complete = () => ({ type: "complete" as const, plan: augment().plan });
const continueThread = () => ({
  type: "continue" as const,
  plan: augment().plan,
  message: { text: "Review the next result." },
});

const continuationHarness = Effect.fn("ThreadPolicyRegistry.test.continuationHarness")(function* (
  continuation: (input: FeatureThreadContinuationInput) => unknown,
  isCurrent: () => boolean = () => true,
  maxContinuations = 3,
  format: FeaturePluginRelease["format"] = 9,
) {
  const services = yield* Layer.build(ThreadPolicyRegistry.layer.pipe(Layer.fresh));
  const registry = Context.get(services, ThreadPolicyRegistry.ThreadPolicyRegistry);
  const customDeclaration: FeatureThreadKindDeclaration = {
    ...declaration,
    continuation: {
      type: "plugin",
      localId: "review-result",
      contractVersion: "1",
      domainId: "reviews",
      maxContinuations,
    },
  };
  const implementation = validateFeatureThreadKindImplementation(
    {
      declaration: customDeclaration,
      config: Schema.Struct({ label: Schema.String }),
      continuation,
    },
    customDeclaration,
  );
  yield* registry.configure({
    format: 1,
    plugins: [
      {
        enabled: true,
        release: {
          ...release,
          format,
          threadKinds: [customDeclaration],
          domains: [{ localId: "reviews", stateVersion: 1, commands: [], events: [], tasks: [] }],
        },
      },
    ],
  });
  yield* registry.finish;
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "continuation-generation",
      implementation,
      isCurrent,
    })
    .pipe(Scope.provide(scope));
  return { registry, scope, pin: yield* registry.resolve(binding), implementation };
});

const { source: _routingSource, ...legacyRoutingFields } = FeatureThreadRoutingInput.fields;
const decodeLegacyRoutingInput = Schema.decodeUnknownSync(Schema.Struct(legacyRoutingFields), {
  onExcessProperty: "error",
});

describe("selected thread policy registrations", () => {
  it.effect.each([8, 9, 10, 11, 12, 13, 14, 15] as const)(
    "only exposes authored routing source to format 15 while preserving format %s callbacks",
    (format) =>
      Effect.gen(function* () {
        let observed: FeatureThreadRoutingInput | undefined;
        const { pin } = yield* routingHarness(
          (input) => {
            observed = format < 15 ? decodeLegacyRoutingInput(input) : input;
            return augment();
          },
          undefined,
          format,
        );
        const request = {
          ...routingRequest(),
          source: { createdBy: "agent", creationSource: "server" },
          relatedWork: [],
        } as const satisfies FeatureThreadRoutingRequest;
        expect(yield* pin.routing!.decide(request)).toEqual(augment());
        const { source, relatedWork, ...legacy } = request;
        expect(observed).toEqual({
          ...legacy,
          binding,
          ...(format >= 10 ? { relatedWork } : {}),
          ...(format >= 15 ? { source } : {}),
        });
        expect(pin.supportsRoutingSource).toBe(format >= 15);
        if (format >= 15) {
          expect(observed!.source).not.toBe(request.source);
          expect(Object.isFrozen(observed!.source)).toBe(true);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("refuses a fresh source-aware request without authorship before calling its hook", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { pin } = yield* routingHarness(
        () => {
          calls++;
          return augment();
        },
        undefined,
        15,
      );
      const result = yield* Effect.result(
        pin.routing!.decide({ ...routingRequest(), relatedWork: [] }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure.reason).toBe("invalid-input");
      expect(calls).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "captures distribution defaults without allowing invalid reconfiguration to replace them",
    () =>
      Effect.gen(function* () {
        const registry = yield* harness();
        const selected = {
          kind: binding.kind,
          configVersion: 1,
          config: { label: "Distribution" },
        };
        yield* registry.configure({
          format: 2,
          plugins: [{ enabled: true, release }],
          defaultThreadPolicySelection: selected,
        });
        const scope = yield* install(registry, "distribution-generation");
        selected.config.label = "Mutated after selection";
        const expected = {
          kind: binding.kind,
          configVersion: 1,
          config: { label: "Distribution" },
          revision: 1,
        };
        expect((yield* registry.resolveDistributionDefault).binding).toEqual(expected);
        const invalid = yield* registry
          .configure({
            format: 2,
            plugins: [{ enabled: false, release }],
            defaultThreadPolicySelection: selected,
          })
          .pipe(Effect.flip);
        expect(invalid.reason).toBe("incompatible");
        expect((yield* registry.resolveDistributionDefault).binding).toEqual(expected);
        yield* Scope.close(scope, Exit.void);
        yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
        yield* install(registry, "replacement-generation");
        expect((yield* registry.resolve(expected)).binding).toEqual(expected);
        expect((yield* registry.resolveDistributionDefault.pipe(Effect.flip)).reason).toBe(
          "unavailable",
        );
      }).pipe(Effect.scoped),
  );

  it.effect.each([8, 9, 10, 11, 12, 13, 14] as const)(
    "allows host approval requests only from format 13, preserving format %s routing",
    (format) =>
      Effect.gen(function* () {
        const proposal = {
          type: "needs-approval" as const,
          summary: "Create a review task.",
          plan: augment().plan,
        };
        const { pin } = yield* routingHarness(
          () => proposal,
          () => true,
          format,
        );
        expect(pin.supportsApprovals).toBe(format >= 13);
        const request = { ...routingRequest(), relatedWork: [] };
        const result = yield* Effect.result(pin.routing!.decide(request));
        if (format >= 13) {
          expect(Result.isSuccess(result)).toBe(true);
          if (Result.isSuccess(result)) {
            expect(result.success).toEqual(proposal);
            expect(Object.isFrozen(result.success)).toBe(true);
            if (result.success.type !== "refused")
              expect(Object.isFrozen(result.success.plan)).toBe(true);
          }
        } else {
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) expect(result.failure.reason).toBe("invalid-decision");
        }
        const ordinary = yield* routingHarness(augment, () => true, format);
        expect(yield* ordinary.pin.routing!.decide(request)).toEqual(augment());
      }),
  );
  it.effect.each([9, 10, 11, 12, 13, 14] as const)(
    "allows continuation approvals only from format 14, preserving format %s decisions",
    (format) =>
      Effect.gen(function* () {
        for (const ready of [complete(), continueThread()]) {
          const proposal = {
            type: "needs-approval" as const,
            summary: "Review the next step.",
            decision: ready,
          };
          const { pin } = yield* continuationHarness(
            () => proposal,
            () => true,
            3,
            format,
          );
          expect(pin.supportsContinuationApprovals).toBe(format >= 14);
          const request = { ...continuationRequest(), relatedWork: [] };
          const result = yield* Effect.result(pin.continuation!.decide(request));
          if (format >= 14) {
            expect(Result.isSuccess(result)).toBe(true);
            if (Result.isSuccess(result)) {
              expect(result.success).toEqual(proposal);
              expect(Object.isFrozen(result.success)).toBe(true);
              if (result.success.type === "needs-approval") {
                expect(Object.isFrozen(result.success.decision)).toBe(true);
                expect(Object.isFrozen(result.success.decision.plan)).toBe(true);
              }
            }
          } else {
            expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-decision");
          }
          const ordinary = yield* continuationHarness(
            () => ready,
            () => true,
            3,
            format,
          );
          expect(yield* ordinary.pin.continuation!.decide(request)).toEqual(ready);
        }
      }),
  );
  it.effect.each([8, 9, 10, 11, 12] as const)(
    "gates initial execution ownership and preserves the callback shape for format %s",
    (format) =>
      Effect.gen(function* () {
        const target = {
          parentRunId: RunId.make("initial-owner-parent"),
          taskId: NodeId.make("initial-owner-task"),
          childThreadId: ThreadId.make("initial-owner-child"),
          key: "review",
        };
        const active = {
          attemptId: RunAttemptId.make("followup-attempt"),
          providerThreadId: ProviderThreadId.make("followup-provider-thread"),
          providerTurnId: ProviderTurnId.make("followup-provider-turn"),
        };
        const followup = {
          key: "follow-up",
          runId: RunId.make("followup-run"),
          messageId: MessageId.make("followup-message"),
          status: "running" as const,
        };
        const initial = {
          key: "initial",
          runId: RunId.make("initial-run"),
          messageId: MessageId.make("initial-message"),
          status: "queued" as const,
          origin: "create" as const,
        };
        const relatedWork: FeatureThreadRelatedWorkSnapshot = [
          {
            target,
            status: "running",
            executions: [initial, { ...followup, active }],
          },
        ];
        const expected =
          format < 10
            ? undefined
            : [
                {
                  target,
                  status: "running",
                  executions:
                    format >= 12
                      ? [initial, { ...followup, active }]
                      : [format >= 11 ? { ...followup, active } : followup],
                },
              ];
        const create = {
          type: "related-work.create",
          key: "another-review",
          initialExecutionKey: "first",
          task: "Review the next change.",
        } as const;
        const routed = { ...augment(), plan: { ...augment().plan, intents: [create] } };
        const harness = yield* routingHarness(
          (input) => {
            expect(input.relatedWork).toEqual(expected);
            if (format >= 12) {
              expect(input.relatedWork).not.toBe(relatedWork);
              expect(Object.isFrozen(input.relatedWork?.[0]?.executions[0])).toBe(true);
            }
            return routed;
          },
          () => true,
          format,
        );
        expect(harness.pin.supportsInitialRelatedWork).toBe(format >= 12);
        const route = routingRequest();
        const revisions = [...route.revisions, { threadId: target.childThreadId, revision: 1 }];
        const result = yield* Effect.result(
          harness.pin.routing!.decide({ ...route, relatedWork, revisions }),
        );
        if (format >= 12) {
          expect(Result.isSuccess(result) && result.success).toEqual(routed);
        } else {
          expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-decision");
        }
        if (format >= 9) {
          const continuation = yield* continuationHarness(
            (input) => {
              expect(input.relatedWork).toEqual(expected);
              return complete();
            },
            () => true,
            3,
            format,
          );
          expect(continuation.pin.supportsInitialRelatedWork).toBe(format >= 12);
          const request = { ...continuationRequest(), relatedWork, revisions };
          expect(yield* continuation.pin.continuation!.decide(request)).toEqual(complete());
          if (format < 12) {
            const invalid = yield* continuationHarness(
              () => ({ ...complete(), plan: routed.plan }),
              () => true,
              3,
              format,
            );
            const refused = yield* Effect.result(invalid.pin.continuation!.decide(request));
            expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-decision");
          }
        }
      }).pipe(Effect.scoped),
  );
  it.effect(
    "gates exact active interruption on format 11 and strips its input from format 10",
    () =>
      Effect.gen(function* () {
        const target = {
          parentRunId: RunId.make("source"),
          taskId: NodeId.make("task"),
          childThreadId: ThreadId.make("child"),
          key: "review",
        };
        const active = {
          attemptId: RunAttemptId.make("attempt"),
          providerThreadId: ProviderThreadId.make("provider-thread"),
          providerTurnId: ProviderTurnId.make("provider-turn"),
        };
        const execution = {
          key: "follow-up",
          runId: RunId.make("run"),
          messageId: MessageId.make("message"),
          status: "running" as const,
          active,
        };
        const relatedWork: FeatureThreadRelatedWorkSnapshot = [
          { target, status: "running", executions: [execution] },
        ];
        const intent = {
          type: "related-work.interrupt",
          target,
          key: execution.key,
          runId: execution.runId,
          ...active,
        } as const;
        const routed = { ...augment(), plan: { ...augment().plan, intents: [intent] } };
        const route = routingRequest();
        const request = {
          ...route,
          relatedWork,
          revisions: [...route.revisions, { threadId: target.childThreadId, revision: 1 }],
        };
        const legacy = yield* routingHarness(
          (input) => {
            expect(input.relatedWork?.[0]?.executions[0]).not.toHaveProperty("active");
            return routed;
          },
          () => true,
          10,
        );
        expect(legacy.pin.supportsRelatedWorkInterrupts).toBe(false);
        const refused = yield* Effect.result(legacy.pin.routing!.decide(request));
        expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-decision");
        const current = yield* routingHarness(
          (input) => {
            expect(input.relatedWork?.[0]?.executions[0]?.active).toEqual(active);
            expect(Object.isFrozen(input.relatedWork?.[0]?.executions[0]?.active)).toBe(true);
            return routed;
          },
          () => true,
          11,
        );
        expect(current.pin.supportsRelatedWorkInterrupts).toBe(true);
        expect(yield* current.pin.routing!.decide(request)).toEqual(routed);
        const invalid = yield* Effect.result(
          current.pin.routing!.decide({
            ...request,
            relatedWork: [
              { target, status: "running", executions: [{ ...execution, status: "queued" }] },
            ],
          }),
        );
        expect(Result.isFailure(invalid) && invalid.failure.reason).toBe("invalid-input");
        const completed = { ...complete(), plan: { ...complete().plan, intents: [intent] } };
        const continuation = {
          ...continuationRequest(),
          relatedWork,
          revisions: request.revisions,
        };
        const oldContinuation = yield* continuationHarness(
          (input) => {
            expect(input.relatedWork?.[0]?.executions[0]).not.toHaveProperty("active");
            return completed;
          },
          () => true,
          3,
          10,
        );
        const rejected = yield* Effect.result(
          oldContinuation.pin.continuation!.decide(continuation),
        );
        expect(Result.isFailure(rejected) && rejected.failure.reason).toBe("invalid-decision");
        const newContinuation = yield* continuationHarness(
          () => completed,
          () => true,
          3,
          11,
        );
        expect(yield* newContinuation.pin.continuation!.decide(continuation)).toEqual(completed);
      }).pipe(Effect.scoped),
  );
  it.effect("gates child controls on format 10 while keeping legacy callback inputs exact", () =>
    Effect.gen(function* () {
      const target = {
        parentRunId: RunId.make("parent-run"),
        taskId: NodeId.make("owned-task"),
        childThreadId: ThreadId.make("owned-child"),
        key: "review",
      };
      const intent = {
        type: "related-work.enqueue",
        target,
        key: "follow-up",
        text: "Review next.",
      } as const;
      const relatedWork: FeatureThreadRelatedWorkSnapshot = [
        { target, status: "running", executions: [] },
      ];
      const route = routingRequest();
      const request = {
        ...route,
        relatedWork,
        revisions: [...route.revisions, { threadId: target.childThreadId, revision: 2 }],
      };
      const routed = { ...augment(), plan: { ...augment().plan, intents: [intent] } };
      let legacyInput: FeatureThreadRoutingInput | undefined;
      const legacy = yield* routingHarness((input) => {
        legacyInput = input;
        return routed;
      });
      expect(legacy.pin.supportsRelatedWork).toBe(false);
      const refused = yield* Effect.result(legacy.pin.routing!.decide(request));
      expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-decision");
      expect(legacyInput).not.toHaveProperty("relatedWork");
      let captured: FeatureThreadRoutingInput | undefined;
      const current = yield* routingHarness(
        (input) => {
          captured = input;
          return routed;
        },
        () => true,
        10,
      );
      expect(current.pin.supportsRelatedWork).toBe(true);
      const owner: ThreadPolicyWorkOwner = {
        pluginId: binding.kind.pluginId,
        domainId: current.pin.routing!.declaration.domainId,
        kindLocalId: binding.kind.localId,
        kindContractVersion: binding.kind.contractVersion,
        bindingRevision: binding.revision,
        key: target.key,
      };
      expect(ThreadPolicyRegistry.threadPolicyPinMatchesWorkOwner(current.pin, owner)).toBe(true);
      expect(ThreadPolicyRegistry.threadPolicyPinMatchesWorkOwner(legacy.pin, owner)).toBe(false);
      for (const change of [
        { pluginId: "other/plugin" },
        { domainId: "removed-domain" },
        { kindLocalId: "other-kind" },
        { kindContractVersion: "2" },
        { bindingRevision: binding.revision + 1 },
      ])
        expect(
          ThreadPolicyRegistry.threadPolicyPinMatchesWorkOwner(current.pin, {
            ...owner,
            ...change,
          }),
        ).toBe(false);
      expect(yield* current.pin.routing!.decide(request)).toEqual(routed);
      expect(captured?.relatedWork).toEqual(relatedWork);
      expect(captured?.relatedWork).not.toBe(relatedWork);
      expect(Object.isFrozen(captured?.relatedWork?.[0]?.target)).toBe(true);
      expect(Object.isFrozen(captured?.relatedWork?.[0]?.executions)).toBe(true);
      for (const invalid of [
        route,
        { ...request, revisions: route.revisions },
        { ...request, relatedWork: [...relatedWork, ...relatedWork] },
      ]) {
        const result = yield* Effect.result(current.pin.routing!.decide(invalid));
        expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-input");
      }
      let legacyContinuation: FeatureThreadContinuationInput | undefined;
      const completed = { ...complete(), plan: { ...complete().plan, intents: [intent] } };
      const oldContinuation = yield* continuationHarness((input) => {
        legacyContinuation = input;
        return completed;
      });
      const continuation = { ...continuationRequest(), relatedWork, revisions: request.revisions };
      const rejected = yield* Effect.result(oldContinuation.pin.continuation!.decide(continuation));
      expect(Result.isFailure(rejected) && rejected.failure.reason).toBe("invalid-decision");
      expect(legacyContinuation).not.toHaveProperty("relatedWork");
      const newContinuation = yield* continuationHarness(
        () => completed,
        () => true,
        3,
        10,
      );
      expect(newContinuation.pin.supportsRelatedWork).toBe(true);
      expect(
        ThreadPolicyRegistry.threadPolicyPinMatchesWorkOwner(newContinuation.pin, {
          ...owner,
          domainId: newContinuation.pin.continuation!.declaration.domainId,
        }),
      ).toBe(true);
      expect(yield* newContinuation.pin.continuation!.decide(continuation)).toEqual(completed);
    }).pipe(Effect.scoped),
  );
  it.effect(
    "keeps ordinary chat available without a plugin runtime and rejects forged defaults",
    () =>
      Effect.gen(function* () {
        const ordinary = yield* ThreadPolicyRegistry.resolveThreadPolicy(
          BUILTIN_CHAT_POLICY_BINDING,
        );
        expect(ordinary.binding).toEqual(BUILTIN_CHAT_POLICY_BINDING);
        expect(ordinary.isCurrent()).toBe(true);
        for (const invalid of [
          { ...BUILTIN_CHAT_POLICY_BINDING, config: { injected: true } },
          { ...BUILTIN_CHAT_POLICY_BINDING, config: [] },
          { ...BUILTIN_CHAT_POLICY_BINDING, configVersion: 2 },
          {
            ...BUILTIN_CHAT_POLICY_BINDING,
            kind: { ...BUILTIN_CHAT_POLICY_BINDING.kind, contractVersion: "2" },
          },
          binding,
        ])
          expect(
            Result.isFailure(
              yield* Effect.result(ThreadPolicyRegistry.resolveThreadPolicy(invalid)),
            ),
          ).toBe(true);
      }),
  );

  it.effect(
    "pins the selected kind and invalidates the old generation across unload and reload",
    () =>
      Effect.gen(function* () {
        const registry = yield* harness();
        const unavailable = yield* Effect.result(registry.resolve(binding));
        expect(Result.isFailure(unavailable) && unavailable.failure.reason).toBe("unavailable");
        const scope = yield* install(registry, "first");
        const first = yield* registry.resolve(binding);
        expect(first.binding).toEqual(binding);
        expect(first.generation).toBe("first");
        expect(Object.isFrozen(first.binding.config)).toBe(true);
        expect(first.isCurrent()).toBe(true);
        yield* Scope.close(scope, Exit.void);
        expect(first.isCurrent()).toBe(false);
        expect(Result.isFailure(yield* Effect.result(registry.resolve(binding)))).toBe(true);
        const replacement = yield* install(registry, "second");
        const second = yield* registry.resolve(binding);
        expect(second.binding).toEqual(binding);
        expect(second.generation).toBe("second");
        expect(first.isCurrent()).toBe(false);
        yield* Scope.close(replacement, Exit.void);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses incompatible configuration and duplicate registration without replacing a winner",
    () =>
      Effect.gen(function* () {
        const registry = yield* harness();
        const scope = yield* install(registry, "first");
        for (const invalid of [
          { ...binding, configVersion: 2 },
          { ...binding, kind: { ...binding.kind, contractVersion: "2" } },
          { ...binding, config: { label: 1 } },
          { ...binding, config: { label: "Review", extra: true } },
        ])
          expect(Result.isFailure(yield* Effect.result(registry.resolve(invalid)))).toBe(true);
        const duplicate = yield* Effect.result(install(registry, "duplicate"));
        expect(Result.isFailure(duplicate) && duplicate.failure.reason).toBe("duplicate");
        expect((yield* registry.resolve(binding)).generation).toBe("first");
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.scoped),
  );

  it.effect("invalidates pins when selection changes and cannot claim the builtin identity", () =>
    Effect.gen(function* () {
      const registry = yield* harness();
      const scope = yield* install(registry, "first");
      const pinned = yield* registry.resolve(binding);
      const collision = yield* Effect.result(
        registry.configure({
          format: 1,
          plugins: [
            {
              enabled: true,
              release: { ...release, pluginId: BUILTIN_CHAT_POLICY_BINDING.kind.pluginId },
            },
          ],
        }),
      );
      expect(Result.isFailure(collision) && collision.failure.reason).toBe("duplicate");
      expect(pinned.isCurrent()).toBe(true);
      yield* registry.configure({ format: 1, plugins: [{ enabled: false, release }] });
      expect(pinned.isCurrent()).toBe(false);
      expect(Result.isFailure(yield* Effect.result(registry.resolve(binding)))).toBe(true);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["decode", "encode"] as const)(
    "refuses an asynchronous configuration %s through the typed error channel",
    (phase) =>
      Effect.gen(function* () {
        const registry = yield* harness();
        const config = Schema.Unknown.pipe(
          Schema.decodeTo(
            Schema.Unknown,
            SchemaTransformation.transformEffect({
              decode: (value) => (phase === "decode" ? Effect.never : Effect.succeed(value)),
              encode: (value) => (phase === "encode" ? Effect.never : Effect.succeed(value)),
            }),
          ),
        );
        yield* install(registry, "asynchronous", config);
        const result = yield* Effect.result(registry.resolve(binding));
        expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-config");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "copies and freezes policy inputs and decisions without changing stable host identity",
    () =>
      Effect.gen(function* () {
        const request = routingRequest();
        let observed: FeatureThreadRoutingInput | undefined;
        const plan = augment();
        const { pin } = yield* routingHarness((input) => {
          observed = input;
          return plan;
        });
        const decision = yield* pin.routing!.decide(request);
        expect(observed).toEqual({ ...request, binding });
        expect(observed!.snapshot).not.toBe(request.snapshot);
        expect(Object.isFrozen(observed!.snapshot.state)).toBe(true);
        expect(Object.isFrozen(observed!.allocatedIds)).toBe(true);
        expect(Object.isFrozen(observed!.binding.config)).toBe(true);
        expect(decision).toEqual(plan);
        expect(Object.isFrozen(decision)).toBe(true);
        plan.plan.state.routed = 2;
        expect(decision).toEqual(augment());
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "async", decide: () => Promise.resolve(augment()) },
    { name: "rejected async", decide: () => Promise.reject(new Error("private-async-failure")) },
    { name: "effect", decide: () => Effect.succeed(augment()) },
    {
      name: "throw",
      decide: () => {
        throw new Error("private-routing-failure");
      },
    },
    {
      name: "unknown intent",
      decide: () => ({
        ...augment(),
        plan: { ...augment().plan, intents: [{ type: "core-event" }] },
      }),
    },
    {
      name: "too many intents",
      decide: () => ({
        ...augment(),
        plan: {
          ...augment().plan,
          intents: Array.from({ length: 33 }, () => ({ type: "notice.publish", text: "notice" })),
        },
      }),
    },
  ])("rejects $name decisions through a fixed typed failure", ({ decide }) =>
    Effect.gen(function* () {
      const { pin } = yield* routingHarness(decide);
      const result = yield* Effect.result(pin.routing!.decide(routingRequest()));
      expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-decision");
      expect(Result.isFailure(result) && result.failure.message).not.toContain("private");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses stale activation and mismatched snapshots before or after a decision", () =>
    Effect.gen(function* () {
      let live = true;
      let calls = 0;
      const { pin, scope } = yield* routingHarness(
        () => {
          calls++;
          live = false;
          return augment();
        },
        () => live,
      );
      const request = routingRequest();
      const invalidInputs = [
        { ...request, snapshot: { ...request.snapshot, pluginId: "different" } },
        { ...request, snapshot: { ...request.snapshot, domainId: "different" } },
        { ...request, parent: { ...request.parent, threadId: ThreadId.make("different") } },
        { ...request, revisions: [] },
        { ...request, revisions: [...request.revisions, ...request.revisions] },
      ];
      for (const invalid of invalidInputs) {
        const result = yield* Effect.result(pin.routing!.decide(invalid));
        expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-input");
      }
      expect(calls).toBe(0);
      const invalidated = yield* Effect.result(pin.routing!.decide(request));
      expect(Result.isFailure(invalidated) && invalidated.failure.reason).toBe("unavailable");
      expect(calls).toBe(1);
      yield* Scope.close(scope, Exit.void);
      const closed = yield* Effect.result(pin.routing!.decide(request));
      expect(Result.isFailure(closed) && closed.failure.reason).toBe("unavailable");
      expect(calls).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("copies and freezes continuation evidence and results with host-owned identity", () =>
    Effect.gen(function* () {
      const request = continuationRequest();
      let observed: FeatureThreadContinuationInput | undefined;
      const result = continueThread();
      const { pin } = yield* continuationHarness((input) => {
        observed = input;
        return result;
      });
      expect(pin.routing).toBeUndefined();
      const decision = yield* pin.continuation!.decide(request);
      expect(observed).toEqual({ ...request, binding });
      expect(observed!.observation).not.toBe(request.observation);
      expect(Object.isFrozen(observed!.observation.lineage.binding.kind)).toBe(true);
      expect(Object.isFrozen(observed!.observation.lineage.handler)).toBe(true);
      expect(Object.isFrozen(observed!.snapshot.state)).toBe(true);
      expect(Object.isFrozen(observed!.allocatedIds)).toBe(true);
      expect(Object.isFrozen(observed!.binding.config)).toBe(true);
      expect(Object.isFrozen(decision)).toBe(true);
      expect(decision).toEqual(result);
      result.message.text = "A later mutation.";
      result.plan.state.routed = 9;
      expect(decision).toEqual(continueThread());
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "async continuation", decide: () => Promise.resolve(complete()) },
    {
      name: "rejected async continuation",
      decide: () => Promise.reject(new Error("private-failure")),
    },
    { name: "effect continuation", decide: () => Effect.succeed(complete()) },
    {
      name: "throwing continuation",
      decide: () => {
        throw new Error("private-failure");
      },
    },
    { name: "empty follow-up", decide: () => ({ ...continueThread(), message: { text: "" } }) },
    {
      name: "oversize follow-up",
      decide: () => ({ ...continueThread(), message: { text: "x".repeat(65_537) } }),
    },
    {
      name: "cross-thread follow-up",
      decide: () => ({
        ...continueThread(),
        message: { text: "Follow up.", threadId: "another-thread" },
      }),
    },
    { name: "forged chain budget", decide: () => ({ ...continueThread(), maxContinuations: 32 }) },
    {
      name: "unknown continuation intent",
      decide: () => ({
        ...complete(),
        plan: { ...complete().plan, intents: [{ type: "core-event" }] },
      }),
    },
  ])("rejects $name through a fixed typed failure", ({ decide }) =>
    Effect.gen(function* () {
      const { pin } = yield* continuationHarness(decide);
      const result = yield* Effect.result(pin.continuation!.decide(continuationRequest()));
      expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-decision");
      expect(Result.isFailure(result) && result.failure.message).not.toContain("private");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects continuation inputs that change the captured owner or authorized snapshot",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const { pin } = yield* continuationHarness(() => {
          calls++;
          return complete();
        });
        const request = continuationRequest();
        const { observation } = request;
        const { lineage } = observation;
        const invalidInputs = [
          { ...request, snapshot: { ...request.snapshot, pluginId: "different" } },
          { ...request, snapshot: { ...request.snapshot, domainId: "different" } },
          { ...request, observation: { ...observation, threadId: ThreadId.make("different") } },
          { ...request, revisions: [] },
          { ...request, revisions: [...request.revisions, ...request.revisions] },
          { ...request, logicalTime: "2026-12-01T00:00:00.000Z" },
          { ...request, observation: { ...observation, resultText: "x".repeat(65_537) } },
          ...[
            { ...lineage, binding: { ...lineage.binding, revision: 2 } },
            { ...lineage, binding: { ...lineage.binding, configVersion: 2 } },
            {
              ...lineage,
              binding: {
                ...lineage.binding,
                kind: { ...lineage.binding.kind, localId: "different" },
              },
            },
            { ...lineage, handler: { ...lineage.handler, domainId: "different" } },
            { ...lineage, handler: { ...lineage.handler, localId: "different" } },
            { ...lineage, depth: 4 },
            { ...lineage, maxContinuations: 33 },
          ].map((invalidLineage) => ({
            ...request,
            observation: { ...observation, lineage: invalidLineage },
          })),
        ];
        for (const invalid of invalidInputs) {
          const result = yield* Effect.result(pin.continuation!.decide(invalid));
          expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-input");
        }
        expect(calls).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { declared: 3, captured: 2, depth: 2, approval: false },
    { declared: 2, captured: 3, depth: 2, approval: false },
    { declared: 3, captured: 2, depth: 2, approval: true },
    { declared: 2, captured: 3, depth: 2, approval: true },
  ])(
    "enforces captured and current continuation budgets ($declared/$captured, approval $approval)",
    ({ declared, captured, depth, approval }) =>
      Effect.gen(function* () {
        let shouldContinue = true;
        const { pin } = yield* continuationHarness(
          () => {
            const decision = shouldContinue ? continueThread() : complete();
            return approval ? { type: "needs-approval", summary: "Review.", decision } : decision;
          },
          () => true,
          declared,
          approval ? 14 : 9,
        );
        const request = continuationRequest();
        const atLimit = {
          ...request,
          ...(approval ? { relatedWork: [] } : {}),
          observation: {
            ...request.observation,
            lineage: { ...request.observation.lineage, maxContinuations: captured, depth },
          },
        };
        const rejected = yield* Effect.result(pin.continuation!.decide(atLimit));
        expect(Result.isFailure(rejected) && rejected.failure.reason).toBe("invalid-decision");
        shouldContinue = false;
        expect(yield* pin.continuation!.decide(atLimit)).toEqual(
          approval
            ? { type: "needs-approval", summary: "Review.", decision: complete() }
            : complete(),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "invalidates stale continuation pins and preserves observation identity across reactivation",
    () =>
      Effect.gen(function* () {
        const seen: FeatureThreadContinuationInput[] = [];
        let live = true;
        const { registry, pin, scope, implementation } = yield* continuationHarness(
          (input) => {
            seen.push(input);
            return complete();
          },
          () => live,
        );
        const request = continuationRequest();
        yield* pin.continuation!.decide(request);
        live = false;
        const stale = yield* Effect.result(pin.continuation!.decide(request));
        expect(Result.isFailure(stale) && stale.failure.reason).toBe("unavailable");
        expect(seen).toHaveLength(1);
        yield* Scope.close(scope, Exit.void);
        yield* registry.register({
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation: "replacement-generation",
          implementation,
          isCurrent: () => true,
        });
        const current = yield* registry.resolve(binding);
        yield* current.continuation!.decide(request);
        expect(current.generation).not.toBe(pin.generation);
        expect(seen).toHaveLength(2);
        expect(seen[0]).toEqual(seen[1]);
      }).pipe(Effect.scoped),
  );

  it.effect("rejects a continuation result if its activation closes during the callback", () =>
    Effect.gen(function* () {
      let live = true;
      const { pin } = yield* continuationHarness(
        () => {
          live = false;
          return complete();
        },
        () => live,
      );
      const result = yield* Effect.result(pin.continuation!.decide(continuationRequest()));
      expect(Result.isFailure(result) && result.failure.reason).toBe("unavailable");
    }).pipe(Effect.scoped),
  );
});

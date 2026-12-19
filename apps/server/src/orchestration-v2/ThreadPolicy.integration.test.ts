import { assert, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const builtin = { type: "builtin", localId: "chat", contractVersion: "1" } as const;
const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: builtin,
  continuation: builtin,
};
const release = {
  format: 29,
  pluginId: "example/thread-policy-integration",
  releaseId: "policy-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  threadKinds: [declaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
} satisfies FeaturePluginRelease;
const selection: ThreadPolicySelection = {
  kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: { label: "Review" },
};
const projectId = ProjectId.make("thread-policy-project");
const modelSelection = {
  instanceId: ProviderInstanceId.make("policy-test-provider"),
  model: "policy-test-model",
};
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process is started in these tests"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerRuntime = (
  name: string,
  settings?: ProviderReplayHarness.ProviderReplayLayerOptions["settings"],
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { runEffectWorker: false, ...(settings && { settings }) },
  ).pipe(Layer.provideMerge(ThreadPolicyRegistry.layer));

/** Configures the selection and registers the kind as a feature activation would. */
const activate = Effect.fn("ThreadPolicy.integration.activate")(function* (
  defaultThreadPolicySelection?: ThreadPolicySelection,
) {
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  yield* registry.configure({
    format: 2,
    plugins: [{ enabled: true, release }],
    ...(defaultThreadPolicySelection && { defaultThreadPolicySelection }),
  });
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: { declaration, config: Schema.Struct({ label: Schema.String }) },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  yield* registry.finish;
  return scope;
});

const create = (
  id: string,
  policySelection?: ThreadPolicySelection,
  inProject = projectId,
): Extract<OrchestrationV2Command, { type: "thread.create" }> => ({
  type: "thread.create",
  commandId: CommandId.make(`${id}:create`),
  threadId: ThreadId.make(id),
  projectId: inProject,
  createdBy: "user",
  creationSource: "web",
  title: "Thread policy integration",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  ...(policySelection === undefined ? {} : { policySelection }),
});

const send = (
  threadId: ThreadId,
  id: string,
  dispatchMode: { readonly type: "defer_start" | "start_immediately" },
) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`${id}:send`),
    threadId,
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(`${id}:message`),
    text: "Run under the selected policy",
    attachments: [],
    dispatchMode,
  }) satisfies OrchestrationV2Command;

const refusalOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) =>
      error._tag === "ThreadPolicyRefusal" && "reason" in error ? error.reason : error._tag,
    ),
  );

it.effect("binds, rebinds and keeps history readable when the policy's plugin unloads", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const scope = yield* activate();
    const ordinary = create("policy-ordinary");
    const custom = create("policy-custom", selection);
    yield* orchestrator.dispatch(ordinary);
    yield* orchestrator.dispatch(custom);
    // The configuration stays in the policy history, out of every full thread payload.
    assert.deepEqual((yield* orchestrator.getThreadProjection(custom.threadId)).thread.policy, {
      kind: selection.kind,
      configVersion: selection.configVersion,
      revision: 1,
    });
    assert.deepEqual((yield* orchestrator.getThreadPolicy({ threadId: custom.threadId })).binding, {
      ...selection,
      revision: 1,
    });
    assert.deepEqual(
      (yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId })).binding,
      BUILTIN_CHAT_POLICY_BINDING,
    );
    assert.equal(
      yield* refusalOf(
        orchestrator.dispatch(create("policy-invalid", { ...selection, config: { label: 4 } })),
      ),
      "invalid-config",
    );

    const rebind = {
      type: "thread.policy.rebind",
      commandId: CommandId.make("policy-ordinary:rebind"),
      threadId: ordinary.threadId,
      expectedBindingRevision: 1,
      selection,
    } satisfies OrchestrationV2Command;
    yield* orchestrator.dispatch(rebind);
    const bound = yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId });
    assert.deepEqual(bound.binding, { ...selection, revision: 2 });
    assert.deepEqual(
      bound.history.entries.map((entry) => entry.binding.revision),
      [2, 1],
    );
    assert.equal(
      yield* refusalOf(
        orchestrator.dispatch({
          ...rebind,
          commandId: CommandId.make("policy-ordinary:stale"),
          selection: BUILTIN_CHAT_POLICY_BINDING,
        }),
      ),
      "stale-binding",
    );

    yield* Scope.close(scope, Exit.void);
    const unavailable = yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId });
    assert.deepEqual(unavailable.availability, { available: false, reason: "unavailable" });
    assert.deepEqual(unavailable.history, bound.history);
    assert.isTrue((yield* orchestrator.dispatch(rebind)).replayed);
    assert.equal(
      yield* refusalOf(
        orchestrator.dispatch(
          send(ordinary.threadId, "policy-ordinary", { type: "start_immediately" }),
        ),
      ),
      "unavailable",
    );
    assert.isEmpty((yield* orchestrator.getThreadProjection(ordinary.threadId)).messages);

    // The way out of a missing policy: rebinding to built-in chat needs no plugin.
    yield* orchestrator.dispatch({
      ...rebind,
      commandId: CommandId.make("policy-ordinary:to-chat"),
      expectedBindingRevision: 2,
      selection: BUILTIN_CHAT_POLICY_BINDING,
    });
    const restored = yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId });
    assert.deepEqual(restored.binding, { ...BUILTIN_CHAT_POLICY_BINDING, revision: 3 });
    assert.deepEqual(restored.availability, { available: true });
  }).pipe(Effect.provide(layerRuntime("thread-policy-selection")), Effect.scoped),
);

it.effect("refuses a rebind while the thread has unfinished work", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* activate();
    const command = create("policy-busy", selection);
    yield* orchestrator.dispatch(command);
    yield* orchestrator.dispatch(send(command.threadId, "policy-busy", { type: "defer_start" }));
    assert.equal(
      yield* refusalOf(
        orchestrator.dispatch({
          type: "thread.policy.rebind",
          commandId: CommandId.make("policy-busy:rebind"),
          threadId: command.threadId,
          expectedBindingRevision: 1,
          selection: BUILTIN_CHAT_POLICY_BINDING,
        }),
      ),
      "busy",
    );
  }).pipe(Effect.provide(layerRuntime("thread-policy-busy")), Effect.scoped),
);

const chatProject = ProjectId.make("thread-policy-chat-project");
const distributionProject = ProjectId.make("thread-policy-distribution-project");

it.effect("captures project, environment and distribution defaults at creation", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* activate({ ...selection, config: { label: "Distribution" } });
    const bindingOf = (id: string) =>
      orchestrator
        .getThreadPolicy({ threadId: ThreadId.make(id) })
        .pipe(Effect.map(({ binding }) => binding));

    yield* orchestrator.dispatch(create("policy-environment"));
    yield* orchestrator.dispatch(create("policy-project", undefined, chatProject));
    yield* orchestrator.dispatch(create("policy-distribution", undefined, distributionProject));
    // An explicit choice wins over every default.
    yield* orchestrator.dispatch(create("policy-explicit", BUILTIN_CHAT_POLICY_BINDING));

    assert.deepEqual(yield* bindingOf("policy-environment"), { ...selection, revision: 1 });
    assert.deepEqual(yield* bindingOf("policy-project"), BUILTIN_CHAT_POLICY_BINDING);
    assert.deepEqual(yield* bindingOf("policy-distribution"), {
      ...selection,
      config: { label: "Distribution" },
      revision: 1,
    });
    assert.deepEqual(yield* bindingOf("policy-explicit"), BUILTIN_CHAT_POLICY_BINDING);
  }).pipe(
    Effect.provide(
      layerRuntime("thread-policy-defaults", {
        defaultThreadPolicySelection: selection,
        projectSettingsOverrides: {
          [chatProject]: { defaultThreadPolicySelection: null },
          [distributionProject]: { defaultThreadPolicySelection: "distribution" },
        },
      }),
    ),
    Effect.scoped,
  ),
);

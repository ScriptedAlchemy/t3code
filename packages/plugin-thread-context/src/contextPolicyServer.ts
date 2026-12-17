import {
  FeatureContextInvocation,
  type FeatureContextImplementation,
  type FeatureContextItem,
  type FeatureContextRequest,
  type FeatureContextTransitionRequest,
} from "@t3tools/plugin-api/feature-context";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  implementFeatureDomainCommand,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import type { ServerFeaturePlugin } from "@t3tools/plugin-api/feature-server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  ContextPolicyState,
  contextPolicyDeclaration,
  contextPolicyDomain,
  contextPolicyIdentity,
  setContextPolicy,
} from "./contextPolicyMetadata.ts";

class ContextPolicyUnavailable extends Schema.TaggedError<
  ContextPolicyUnavailable,
  { readonly brand: unique symbol }
>()("ContextPolicyUnavailable", {}) {}

const decodeState = Schema.decodeUnknownEffect(ContextPolicyState);

const domain: FeatureDomainImplementation = {
  declaration: contextPolicyDomain,
  state: ContextPolicyState,
  initialState: { instruction: "Keep repository changes confined to the active project." },
  commands: [
    implementFeatureDomainCommand(setContextPolicy, ({ command }) =>
      Result.succeed({
        state: command,
        events: [],
        intents: [],
        jobs: [],
        result: { present: command.instruction !== null },
      }),
    ),
  ],
  events: [],
  tasks: [],
};

const policy: FeatureContextImplementation = {
  declaration: contextPolicyDeclaration,
  transition: Effect.fn("ContextPolicyFixture.transition")(function* (
    request: FeatureContextTransitionRequest,
  ) {
    const invocation = yield* FeatureContextInvocation;
    const snapshot = yield* invocation.readDomainSnapshot(contextPolicyDomain.localId);
    const state = yield* decodeState(snapshot.state);
    if (state.restartSummary === undefined) return { action: "continue" as const };
    const evidence = yield* FeatureEvidence;
    const workspace = yield* evidence.readWorkspace;
    if (workspace.revision !== request.coverage.revision)
      return yield* new ContextPolicyUnavailable({});
    return {
      action: "restart" as const,
      coverage: request.coverage,
      summary: state.restartSummary,
    };
  }),
  collect: Effect.fn("ContextPolicyFixture.collect")(function* () {
    const invocation = yield* FeatureContextInvocation;
    const snapshot = yield* invocation.readDomainSnapshot(contextPolicyDomain.localId);
    const state = yield* decodeState(snapshot.state);
    if (state.instruction === null) return yield* new ContextPolicyUnavailable({});
    return [
      {
        localId: "policy",
        sourceId: "project-policy",
        sourceRevision: String(snapshot.revision),
        text: `Project policy: ${state.instruction}`,
      },
    ];
  }),
  revalidate: Effect.fn("ContextPolicyFixture.revalidate")(function* (
    _request: FeatureContextRequest,
    items: ReadonlyArray<FeatureContextItem>,
  ) {
    const invocation = yield* FeatureContextInvocation;
    const snapshot = yield* invocation.readDomainSnapshot(contextPolicyDomain.localId);
    const state = yield* decodeState(snapshot.state);
    return (
      state.instruction !== null &&
      items.length === 1 &&
      items.every(
        (item) =>
          item.localId === "policy" &&
          item.sourceId === "project-policy" &&
          item.sourceRevision === String(snapshot.revision) &&
          item.text === `Project policy: ${state.instruction}`,
      )
    );
  }),
};

export const featurePlugin = {
  ...contextPolicyIdentity,
  target: "node",
  domains: [domain],
  contexts: [policy],
  activate: Effect.succeed([]),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureContextInvocation,
  effectGen: Effect.gen,
  contextService: Context.Service,
  inspectDeliveryHistory: Effect.fn("ContextPolicyFixture.inspectDeliveryHistory")(function* (
    sourceId: string,
  ) {
    const invocation = yield* FeatureContextInvocation;
    return {
      nativeSession: yield* invocation.readNativeSession,
      page: yield* invocation.queryDeliveries({ source: { sourceId }, limit: 1 }),
      observations: yield* invocation.readDeliveryObservations({ limit: 100 }),
    };
  }),
};

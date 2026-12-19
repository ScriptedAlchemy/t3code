import {
  AuthOrchestrationReadScope,
  HostedConversationSummaryExpansion,
  HostedConversationSummaryRead,
  HostedConversationSummarySearch,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type HostedConversationSummaryError,
  type HostedConversationSummaryExpandInput,
  type HostedConversationSummaryReadInput,
  type HostedConversationSummarySearchInput,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as FeatureRuntime from "../../plugins/FeatureRuntime.ts";

const operations = {
  latest: "thread-summary",
  history: "thread-summary-history",
} as const;

type Operation = (typeof operations)[keyof typeof operations];
type Caller = FeatureRuntime.FeaturePrincipal & { readonly environmentId: EnvironmentId };

const findReader = (
  tools: ReadonlyArray<FeatureRuntime.FeatureToolBinding>,
  operation: Operation,
) =>
  tools.find(
    ({ pluginId, declaration, version, isCurrent }) =>
      pluginId === "tracedecay/workspace" &&
      declaration.access === "read" &&
      declaration.localId === operation &&
      declaration.operationId === operation &&
      version === "1" &&
      isCurrent(),
  );

export const isAvailable = (
  tools: ReadonlyArray<FeatureRuntime.FeatureToolBinding>,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) =>
  scopes.includes(AuthOrchestrationReadScope) &&
  findReader(tools, operations.latest) !== undefined &&
  findReader(tools, operations.history) !== undefined;

const unavailable = { _tag: "plugin-unavailable" } as const;
const invalidResult = { _tag: "read-failed", reason: "invalid-result" } as const;

const invoke = Effect.fn("HostedConversationSummaries.invoke")(function* <Result>(
  operation: Operation,
  target: HostedConversationSummaryReadInput,
  input: unknown,
  caller: Caller,
  decode: (value: unknown) => Effect.Effect<Result, Schema.SchemaError>,
) {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  const binding = findReader(runtime.tools, operation);
  if (binding === undefined) return yield* Effect.fail(unavailable);
  const { projectId, threadId } = target;
  const random = yield* SecureRandom.SecureRandom;
  const response = yield* runtime
    .invokeTool(
      {
        name: binding.name,
        environmentId: caller.environmentId,
        projectId,
        threadId,
        requestId: yield* random.uuidV4(),
        input,
      },
      caller,
    )
    .pipe(
      Effect.mapError((error): HostedConversationSummaryError => {
        switch (error.code) {
          case "unavailable":
          case "incompatible":
            return unavailable;
          case "invalid-scope":
            return { _tag: "thread-project-mismatch", projectId, threadId };
          case "invalid-input":
            return { _tag: "read-failed", reason: "invalid-input" };
          default:
            return { _tag: "read-failed", reason: "plugin-failed" };
        }
      }),
    );
  const value = yield* decode(response.value).pipe(Effect.mapError(() => invalidResult));
  if (!binding.isCurrent()) return yield* Effect.fail(unavailable);
  return value;
});

const decodeRead = Schema.decodeUnknownEffect(HostedConversationSummaryRead);
const decodeSearch = Schema.decodeUnknownEffect(HostedConversationSummarySearch);
const decodeExpansion = Schema.decodeUnknownEffect(HostedConversationSummaryExpansion);

export const read = Effect.fn("HostedConversationSummaries.read")(
  (target: HostedConversationSummaryReadInput, caller: Caller) =>
    invoke(operations.latest, target, {}, caller, decodeRead),
);

export const search = Effect.fn("HostedConversationSummaries.search")(function* (
  { projectId, threadId, ...input }: HostedConversationSummarySearchInput,
  caller: Caller,
) {
  const result = yield* invoke(
    operations.history,
    { projectId, threadId },
    input,
    caller,
    decodeSearch,
  );
  if (
    result.state === "matches" &&
    input.limit !== undefined &&
    result.summaries.length > input.limit
  )
    return yield* Effect.fail(invalidResult);
  return result;
});

export const expand = Effect.fn("HostedConversationSummaries.expand")(function* (
  { projectId, threadId, ...input }: HostedConversationSummaryExpandInput,
  caller: Caller,
) {
  const result = yield* invoke(
    operations.history,
    { projectId, threadId },
    input,
    caller,
    decodeExpansion,
  );
  if (result.state !== "ready") return result;
  if (
    result.summary.runId !== input.runId ||
    result.summary.revision !== input.revision ||
    result.step?.index !== input.step ||
    result.excerpts.reduce((sum, { text }) => sum + text.length, 0) > (input.maxChars ?? 8_000)
  )
    return yield* Effect.fail(invalidResult);

  return result;
});

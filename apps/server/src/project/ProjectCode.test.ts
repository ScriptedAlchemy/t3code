import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  PluginOperationError,
  type PluginOperationJson,
  ProjectId,
  type ProjectCodeQueryResult,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as FeatureRuntime from "../plugins/FeatureRuntime.ts";
import type { FeatureToolBinding, FeatureToolInput } from "../plugins/FeatureToolDispatch.ts";
import * as ProjectCode from "./ProjectCode.ts";

const environmentId = EnvironmentId.make("code-host");
const projectId = ProjectId.make("project");
const threadId = ThreadId.make("thread");
const scopes = [AuthFilesystemReadScope, AuthOrchestrationReadScope];
const status: ProjectCodeQueryResult = {
  operation: "status",
  checkoutPath: "/repo",
  matches: [],
  nodes: [],
  edges: [],
  files: [],
  unresolvedReferences: [],
  selection: { state: "not-required", candidates: [] },
  sourceDigests: [],
  stats: null,
  coverage: {
    state: "partial",
    catalogRevision: "test",
    relationSemantics: "static-candidates",
    columnEncoding: "utf16-code-units",
    languages: ["typescript"],
    filesListed: 1,
    filesIndexed: 1,
    filesSkipped: 0,
    filesUnsupported: 0,
    filesFailed: 0,
    pendingReferences: 0,
    resultLimitReached: false,
    limitations: [],
  },
};

const binding = (pluginId: string): FeatureToolBinding => ({
  pluginId,
  releaseId: "release",
  hostApiVersion: "1",
  generation: "1",
  name: "t3_plugin_tracedecay_code-query",
  declaration: {
    localId: "code-query",
    access: "read",
    operationId: "code-query",
    title: "Query project code",
    description: "Query project code.",
  },
  version: "1",
  input: Schema.Unknown,
  output: Schema.Unknown,
  isCurrent: () => true,
});

const run = <A, E>(
  effect: Effect.Effect<A, E, FeatureRuntime.FeatureRuntime | SecureRandom.SecureRandom>,
  tools: ReadonlyArray<FeatureToolBinding>,
  answer: (
    input: FeatureToolInput,
  ) => Effect.Effect<typeof PluginOperationJson.Type, PluginOperationError>,
) =>
  Effect.gen(function* () {
    const empty = yield* FeatureRuntime.FeatureRuntime.pipe(
      Effect.provide(FeatureRuntime.layerEmpty),
    );
    return yield* effect.pipe(
      Effect.provideService(FeatureRuntime.FeatureRuntime, {
        ...empty,
        tools,
        invokeTool: (input) =>
          answer(input).pipe(Effect.map((value) => ({ requestId: input.requestId, value }))),
      }),
      Effect.provide(SecureRandom.layerWebCrypto),
    );
  });

it("reports availability only for TraceDecay's code reader and a caller that can read files", () => {
  expect(ProjectCode.isAvailable([binding("tracedecay/workspace")], scopes)).toBe(true);
  expect(ProjectCode.isAvailable([binding("example/other")], scopes)).toBe(false);
  expect(
    ProjectCode.isAvailable([binding("tracedecay/workspace")], [AuthOrchestrationReadScope]),
  ).toBe(false);
});

it.effect("routes a query to TraceDecay in the calling agent's thread", () =>
  Effect.gen(function* () {
    const calls: Array<FeatureToolInput> = [];
    const result = yield* run(
      ProjectCode.query(
        { projectId, query: { operation: "status" } },
        { environmentId, sessionId: "session", scopes, threadId },
      ),
      [binding("tracedecay/workspace")],
      (input) => Effect.sync(() => calls.push(input)).pipe(Effect.as(status)),
    );
    expect(result).toEqual(status);
    expect(calls).toMatchObject([
      {
        name: "t3_plugin_tracedecay_code-query",
        threadId,
        projectId,
        input: { operation: "status" },
      },
    ]);
  }),
);

it.effect("names TraceDecay as missing and asks for a thread instead of answering itself", () =>
  Effect.gen(function* () {
    const unavailable = yield* run(
      ProjectCode.query(
        { projectId, threadId, query: { operation: "status" } },
        { environmentId, sessionId: "session", scopes },
      ),
      [],
      () => Effect.die("no plugin to call"),
    ).pipe(Effect.flip);
    expect(unavailable._tag).toBe("ProjectCodeUnavailable");

    const threadless = yield* run(
      ProjectCode.query(
        { projectId, query: { operation: "status" } },
        { environmentId, sessionId: "session", scopes },
      ),
      [binding("tracedecay/workspace")],
      () => Effect.die("no thread to read"),
    ).pipe(Effect.flip);
    expect(threadless._tag).toBe("ProjectCodeThreadRequired");
  }),
);

it.effect("maps a foreign thread and an answer for another operation to typed failures", () =>
  Effect.gen(function* () {
    const query = ProjectCode.query(
      { projectId, threadId, query: { operation: "freshness" } },
      { environmentId, sessionId: "session", scopes },
    );
    const mismatch = yield* run(query, [binding("tracedecay/workspace")], (input) =>
      Effect.fail(
        new PluginOperationError({
          requestId: input.requestId,
          code: "invalid-scope",
          retryable: false,
        }),
      ),
    ).pipe(Effect.flip);
    expect(mismatch).toMatchObject({ _tag: "ProjectCodeThreadMismatch", projectId, threadId });

    const wrongAnswer = yield* run(query, [binding("tracedecay/workspace")], () =>
      Effect.succeed(status),
    ).pipe(Effect.flip);
    expect(wrongAnswer).toMatchObject({ _tag: "ProjectCodeQueryFailed", reason: "invalid-result" });
  }),
);

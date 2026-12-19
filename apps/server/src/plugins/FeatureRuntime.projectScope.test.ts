import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
  type PluginOperationInput,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  FEATURE_PLUGIN_API_VERSION,
  decodeFeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import { FeatureInvocation, implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { compileFeatureOperations, makeFeatureInvoker } from "./FeatureRuntime.ts";

const environmentId = EnvironmentId.make("environment:project-features");
const projectId = ProjectId.make("project:with-thread");
const zeroThreadProjectId = ProjectId.make("project:zero-thread");
const threadId = ThreadId.make("thread:project-features");
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const principal = { sessionId: "session:reader", scopes: [AuthOrchestrationReadScope] };

const projectDefinition = defineFeatureOperation({
  localId: "read-project",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({ echo: Schema.String }),
  output: Schema.Struct({
    scope: Schema.Struct({
      type: Schema.Literal("project"),
      environmentId: Schema.String,
      projectId: Schema.String,
    }),
    echo: Schema.String,
    sessionId: Schema.String,
    threadVisible: Schema.Boolean,
    canQueryWorker: Schema.Boolean,
  }),
  error: Schema.Never,
});
const readProject = implementFeatureOperation(projectDefinition, (input) =>
  Effect.gen(function* () {
    const invocation = yield* FeatureServiceInvocation;
    const thread = yield* Effect.serviceOption(FeatureInvocation);
    return {
      scope: invocation.scope as Extract<typeof invocation.scope, { readonly type: "project" }>,
      echo: input.echo,
      sessionId: (invocation.principal as { readonly sessionId: string }).sessionId,
      threadVisible: Option.isSome(thread),
      canQueryWorker:
        invocation.queryProjectRoot !== undefined ||
        invocation.queryProjectRepository !== undefined,
    };
  }),
);
const threadDefinition = defineFeatureOperation({
  localId: "read-thread",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ echo: Schema.String }),
  output: Schema.Struct({ threadId: Schema.String }),
  error: Schema.Never,
});
const readThread = implementFeatureOperation(threadDefinition, () =>
  FeatureInvocation.useSync(({ scope }) => ({ threadId: scope.threadId })),
);

const release = decodeFeaturePluginSelection({
  format: 1,
  plugins: [
    {
      enabled: true,
      release: {
        format: 29,
        pluginId: "example/project",
        releaseId: "project-v1",
        hostApiVersion: FEATURE_PLUGIN_API_VERSION,
        effectVersion: effectPackageJson.version,
        reactVersion: "19.2.4",
        operations: [
          { localId: projectDefinition.localId, version: "1", scope: "project", access: "read" },
          { localId: threadDefinition.localId, version: "1", scope: "thread", access: "read" },
        ],
        contributions: [],
        artifacts: {
          node: {
            entry: "https://plugins.example.test/project/v1/node/mf-manifest.json",
            expose: "./feature",
          },
          web: { entry: "/federation/project/v1/web/mf-manifest.json", expose: "./feature" },
        },
      },
    },
  ],
}).plugins[0]!.release;

const layerRecords = Layer.merge(ProjectStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.tap((context) =>
    Effect.gen(function* () {
      const projects = Context.get(context, ProjectStore.ProjectStoreV2);
      const threads = Context.get(context, ProjectionStore.ProjectionStoreV2);
      const at = DateTime.formatIso(now);
      for (const [sequence, id] of [projectId, zeroThreadProjectId].entries()) {
        yield* projects.apply({
          aggregateKind: "project",
          aggregateId: id,
          occurredAt: at,
          sequence: sequence + 1,
          eventId: EventId.make(`event:${id}`),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: id,
            title: "Registered project",
            workspaceRoot: `/workspace/${id}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
      }
      const thread = makeThread(threadId, now, { projectId, title: "Thread" });
      yield* threads.apply(threadCreatedEvent("event:thread:created", thread));
    }),
  ),
);

// Exercise the invocation boundary independently of the format 29 loading gate.
const generation = "gen-project";
const build = () =>
  Effect.gen(function* () {
    const operations = compileFeatureOperations([readProject, readThread], release);
    const scope = yield* Scope.fork(yield* Effect.scope);
    const active = new Map([
      [
        release.pluginId,
        {
          releaseId: release.releaseId,
          generation,
          scope,
          operations,
          queryWorker: undefined,
        },
      ],
    ]);
    const context = yield* Layer.build(
      Layer.merge(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        layerRecords,
      ),
    );
    const invoke = yield* makeFeatureInvoker(active, () => false).pipe(Effect.provide(context));
    return { invoke };
  });

const projectScope = { type: "project" as const, environmentId, projectId: zeroThreadProjectId };

function request(patch: Partial<PluginOperationInput> = {}): PluginOperationInput {
  return {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation,
    operationId: projectDefinition.localId,
    operationVersion: "1",
    requestId: "request:project",
    scope: projectScope,
    input: { echo: "hello" },
    ...patch,
  };
}

const failureCode = <A>(effect: Effect.Effect<A, { readonly code: string }>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.code));

describe("project-scoped feature operations", () => {
  it.effect("runs in a registered project with no threads and exposes no thread context", () =>
    Effect.gen(function* () {
      const runtime = yield* build();
      // An ambient FeatureInvocation from the caller must not leak into the project handler.
      const result = yield* runtime.invoke(request(), principal).pipe(
        Effect.provideService(FeatureInvocation, {
          scope: { environmentId, projectId, threadId },
          principal: { sessionId: "ambient" },
          readThreadContext: Effect.die("ambient thread context"),
        }),
      );
      expect(result).toEqual({
        requestId: "request:project",
        value: {
          scope: projectScope,
          echo: "hello",
          sessionId: "session:reader",
          threadVisible: false,
          // No project worker is registered and the caller lacks file read access.
          canQueryWorker: false,
        },
      });
      // A project that also has threads is admitted the same way, without naming one.
      expect(
        yield* runtime.invoke(request({ scope: { ...projectScope, projectId } }), principal),
      ).toMatchObject({ value: { scope: { projectId } } });
    }).pipe(Effect.scoped),
  );

  it.effect("fails closed when the scope kind does not match the declared operation", () =>
    Effect.gen(function* () {
      const runtime = yield* build();
      const threadScope = { environmentId, projectId, threadId };
      expect(yield* failureCode(runtime.invoke(request({ scope: threadScope }), principal))).toBe(
        "invalid-scope",
      );
      expect(
        yield* failureCode(
          runtime.invoke(
            request({ operationId: threadDefinition.localId, scope: projectScope }),
            principal,
          ),
        ),
      ).toBe("invalid-scope");
      // The thread path is unchanged for a thread operation.
      expect(
        yield* runtime.invoke(
          request({ operationId: threadDefinition.localId, scope: threadScope }),
          principal,
        ),
      ).toMatchObject({ value: { threadId } });
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a project scope that names a thread or omits its kind", () =>
    Effect.gen(function* () {
      const runtime = yield* build();
      for (const scope of [
        { ...projectScope, threadId },
        { environmentId, projectId: zeroThreadProjectId },
        { environmentId, projectId, threadId, type: "project" },
      ]) {
        expect(
          yield* failureCode(
            runtime.invoke(request({ scope: scope as PluginOperationInput["scope"] }), principal),
          ),
        ).toBe("invalid-input");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("rejects unknown projects, foreign environments and missing read access", () =>
    Effect.gen(function* () {
      const runtime = yield* build();
      for (const scope of [
        { ...projectScope, projectId: ProjectId.make("project:unknown") },
        { ...projectScope, environmentId: EnvironmentId.make("environment:other") },
      ]) {
        expect(yield* failureCode(runtime.invoke(request({ scope }), principal))).toBe(
          "invalid-scope",
        );
      }
      expect(yield* failureCode(runtime.invoke(request(), { ...principal, scopes: [] }))).toBe(
        "forbidden",
      );
    }).pipe(Effect.scoped),
  );

  it("refuses activation when a project operation requires a thread checkout", () => {
    const checkoutProject = {
      ...readProject,
      definition: { ...readProject.definition, requiresCheckout: true },
    };
    expect(() => compileFeatureOperations([checkoutProject, readThread], release)).toThrow();
  });
});

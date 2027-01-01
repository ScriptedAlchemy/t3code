import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "effect-rstest";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FEATURE_PLUGIN_START_LIMIT_MS,
  FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
  PLUGIN_OPERATION_MAX_BYTES,
  ServerFeaturePlugin,
  type PluginOperationInput,
} from "@t3tools/contracts/plugins";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { BUILTIN_CHAT_POLICY_BINDING } from "@t3tools/contracts/threadPolicy";
import {
  defineFeatureOperation,
  defineFeatureScreenOperation,
  type FeaturePluginIdentity,
} from "@t3tools/plugin-api/feature";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import {
  FeatureCompanion,
  FeatureDomainReadError,
  FeatureInvocation,
  implementFeatureOperation,
  type FeatureOperationHandler,
} from "@t3tools/plugin-api/feature-server";
import {
  FeatureState,
  type FeatureStateDeclaration,
  type FeatureStateImplementation,
} from "@t3tools/plugin-api/feature-state";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import migrateFeatureState from "../persistence/FederationMigrations/134_FeaturePluginState.ts";
import * as AgentCommands from "./AgentCommands.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import { ContextRegistry, layer as layerContextRegistry } from "./ContextRegistry.ts";
import * as EvaluationPlugin from "../modelEvaluations/EvaluationPlugin.ts";
import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";
import { DomainRegistry, layer as layerDomainRegistry } from "./DomainRegistry.ts";
import {
  type FeatureCompanionLookup,
  FeatureCompanions,
  FeatureSelectionCheck,
  FeatureRuntime,
  layerFromSelection,
  type FeatureRemoteLoader,
} from "./FeatureRuntime.ts";

const environmentId = EnvironmentId.make("environment:features");
const projectId = ProjectId.make("project:features");
const otherProjectId = ProjectId.make("project:other");
const threadId = ThreadId.make("thread:features");
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const principal = { sessionId: "session:reader", scopes: [AuthOrchestrationReadScope] };

const definition = defineFeatureOperation({
  localId: "read-context",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ echo: Schema.String }),
  output: Schema.Struct({
    title: Schema.String,
    project: Schema.String,
    echo: Schema.String,
    sessionId: Schema.String,
  }),
  error: Schema.Struct({ code: Schema.Literal("not-ready") }),
});
const readContext = implementFeatureOperation(definition, (input) =>
  Effect.gen(function* () {
    const invocation = yield* FeatureInvocation;
    const context = yield* invocation.readThreadContext;
    return {
      title: context.threadTitle,
      project: context.projectTitle,
      echo: input.echo,
      sessionId: invocation.principal.sessionId,
    };
  }),
);

const release: FeaturePluginRelease = {
  format: 1,
  pluginId: "example/context",
  releaseId: "context-v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: "19.2.4",
  operations: [{ localId: definition.localId, version: "1", scope: "thread", access: "read" }],
  contributions: [{ localId: "context", kind: "toolbar", order: 10 }],
  artifacts: {
    node: {
      entry: "https://plugins.example.test/context/v1/node/mf-manifest.json",
      expose: "./feature",
    },
    web: { entry: "/federation/context/v1/web/mf-manifest.json", expose: "./feature" },
  },
};

const captureLogs = () => {
  const logged: unknown[] = [];
  const logger = Logger.make(({ message }) => {
    logged.push(message);
  });
  return { logged, layer: Logger.layer([logger]) };
};

/** Waits for the catalog the runtime publishes once a plugin settles. */
const catalogWhere = (
  runtime: FeatureRuntime["Service"],
  matches: (plugin: FeatureRuntime["Service"]["catalog"][number]) => boolean,
) =>
  runtime.catalogChanges.pipe(
    Stream.filter(([plugin]) => plugin !== undefined && matches(plugin)),
    Stream.runHead,
  );

const layerRecords = (missingProject: boolean, deletedThread: boolean) =>
  Layer.merge(ProjectStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.tap((context) =>
      Effect.gen(function* () {
        const projects = Context.get(context, ProjectStore.ProjectStoreV2);
        const threads = Context.get(context, ProjectionStore.ProjectionStoreV2);
        const at = DateTime.formatIso(now);
        for (const id of missingProject ? [otherProjectId] : [projectId, otherProjectId]) {
          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: id,
            occurredAt: at,
            sequence: id === projectId ? 1 : 2,
            eventId: EventId.make(`event:${id}`),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: id,
              title: "Canonical project",
              workspaceRoot: `/workspace/${id}`,
              defaultModelSelection: null,
              scripts: [],
              createdAt: at,
              updatedAt: at,
            },
          });
        }
        const thread = makeThread(threadId, now, { projectId, title: "Canonical thread" });
        yield* threads.apply(threadCreatedEvent("event:thread:created", thread));
        if (deletedThread) {
          yield* threads.apply({
            id: EventId.make("event:thread:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...thread, deletedAt: now },
          });
        }
      }),
    ),
  );

const stateStorageLayer = () =>
  FeatureStateStore.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(migrateFeatureState).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );

function fixture(
  options: {
    readonly activate?: Effect.Effect<
      ReadonlyArray<FeatureOperationHandler>,
      never,
      Scope.Scope | FeatureState
    >;
    readonly stateStore?: FeatureStateStore.FeatureStateStore["Service"];
    readonly selected?: unknown;
    readonly load?: FeatureRemoteLoader;
    readonly deletedThread?: boolean;
    readonly missingProject?: boolean;
    readonly providerPlugins?: ReadonlyArray<FeaturePluginIdentity>;
  } = {},
) {
  const module = {
    featurePlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      activate: options.activate ?? Effect.succeed([readContext]),
    },
  };
  return layerFromSelection(
    options.selected ?? { format: 1, plugins: [{ enabled: true, release }] },
    options.load ?? (() => Promise.resolve(module)),
    options.providerPlugins,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        options.stateStore === undefined
          ? stateStorageLayer()
          : Layer.succeed(FeatureStateStore.FeatureStateStore, options.stateStore),
        SecureRandom.layerWebCrypto,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        layerRecords(options.missingProject ?? false, options.deletedThread ?? false),
      ),
    ),
  );
}

const build = (layer: ReturnType<typeof fixture>) =>
  Layer.build(layer).pipe(Effect.map((context) => Context.get(context, FeatureRuntime)));

function request(
  runtime: FeatureRuntime["Service"],
  patch: Partial<PluginOperationInput> = {},
): PluginOperationInput {
  const pluginId = patch.pluginId ?? release.pluginId;
  return {
    pluginId,
    releaseId: release.releaseId,
    generation:
      runtime.catalog.find((plugin) => plugin.pluginId === pluginId)?.generation ?? "unavailable",
    operationId: definition.localId,
    operationVersion: definition.version,
    requestId: "request:context",
    scope: { environmentId, projectId, threadId },
    input: { echo: "hello" },
    ...patch,
  };
}

describe("feature activation and operations", () => {
  it.effect("finishes an empty context catalog and releases selection ownership on close", () =>
    Effect.gen(function* () {
      const layer = fixture({ selected: { format: 1, plugins: [] } }).pipe(
        Layer.provideMerge(Layer.merge(layerContextRegistry, layerDomainRegistry)),
      );
      const scope = yield* Scope.fork(yield* Effect.scope);
      const context = yield* Layer.buildWithScope(layer, scope);
      const contexts = Context.get(context, ContextRegistry);
      const domains = Context.get(context, DomainRegistry);
      yield* contexts.ready;
      expect(contexts.declarations()).toEqual([]);
      expect((yield* domains.claimSelection.pipe(Effect.flip)).reason).toBe("duplicate");
      yield* Scope.close(scope, Exit.void);
      yield* domains.claimSelection;
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a distribution default this host cannot run refuses without stopping the runtime",
    () =>
      Effect.gen(function* () {
        const builtin = { type: "builtin", localId: "chat", contractVersion: "1" } as const;
        const kind = { pluginId: "example/kinds", localId: "review", contractVersion: "1" };
        const context = yield* Layer.build(
          fixture({
            selected: {
              format: 2,
              plugins: [
                {
                  enabled: true,
                  release: {
                    ...release,
                    format: 29,
                    pluginId: kind.pluginId,
                    operations: [],
                    contributions: [],
                    artifacts: { node: release.artifacts.node },
                    threadKinds: [
                      {
                        localId: kind.localId,
                        contractVersion: "1",
                        configVersion: 1,
                        routing: builtin,
                        continuation: builtin,
                      },
                    ],
                    // The fixture has no preview service, so the host sets this release aside.
                    previews: [{ localId: "screen", title: "Screen", version: "1" }],
                  },
                },
                { enabled: true, release },
              ],
              defaultThreadPolicySelection: { kind, configVersion: 1, config: {} },
            },
          }).pipe(Layer.provideMerge(ThreadPolicyRegistry.layer)),
        );
        const runtime = Context.get(context, FeatureRuntime);
        const registry = Context.get(context, ThreadPolicyRegistry.ThreadPolicyRegistry);
        expect(runtime.catalog.map(({ pluginId, available }) => [pluginId, available])).toEqual([
          [kind.pluginId, false],
          [release.pluginId, true],
        ]);
        expect(runtime.distributionThreadPolicyDefault).toEqual(kind);
        expect(yield* runtime.distributionThreadPolicyDefaultAvailable).toBe(false);
        const inherited = yield* registry.resolveDistributionDefault.pipe(Effect.flip);
        expect(inherited.reason).toBe("unavailable");
        const chat = yield* registry.resolve(BUILTIN_CHAT_POLICY_BINDING);
        expect(chat.binding).toEqual(BUILTIN_CHAT_POLICY_BINDING);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["projectStorage", "previews"] as const)(
    "leaves state unclaimed and Node code unloaded without support for %s",
    (capability) =>
      Effect.gen(function* () {
        const stateStore = yield* FeatureStateStore.FeatureStateStore;
        const namespace = "example.unavailable-companion";
        const companion = {
          ...release,
          format: 29,
          pluginId: "example/unavailable-companion",
          ...(capability === "previews"
            ? { previews: [{ localId: "screen", title: "Screen", version: "1" }] }
            : {
                projectStorage: [
                  { localId: "data", schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
                ],
              }),
          state: {
            scope: "environment",
            namespace,
            schemaVersion: 1,
            minimumReaderVersion: 1,
            migrations: [{ id: "initial", checksum: "a".repeat(64), fromVersion: 0, toVersion: 1 }],
          },
        } satisfies FeaturePluginRelease;
        let loaded = false;
        const runtime = yield* build(
          fixture({
            stateStore,
            selected: { format: 1, plugins: [{ enabled: true, release: companion }] },
            load: () => {
              loaded = true;
              return Promise.resolve(undefined);
            },
          }),
        );
        expect(runtime.catalog[0]?.available).toBe(false);
        expect(loaded).toBe(false);
        expect(yield* stateStore.inspect(namespace)).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("binds blind evaluation only while its declared plugin is active", () =>
    Effect.gen(function* () {
      const evaluation = {
        ...release,
        format: 29,
        pluginId: "t3/model-evaluations",
        operations: [],
        contributions: [],
        artifacts: { node: release.artifacts.node },
        modelEvaluation: "1",
      } satisfies FeaturePluginRelease;
      const layer = fixture({
        selected: { format: 1, plugins: [{ enabled: true, release: evaluation }] },
        load: () =>
          Promise.resolve({
            featurePlugin: {
              ...evaluation,
              target: "node",
              modelEvaluation: {
                rubric: "Score this task",
                rubricVersion: "1",
                summarize: () => [],
              },
              activate: Effect.succeed([]),
            },
          }),
      }).pipe(Layer.provideMerge(EvaluationPlugin.layer));
      const scope = yield* Scope.fork(yield* Effect.scope);
      const context = yield* Layer.buildWithScope(layer, scope);
      const plugin = Context.get(context, EvaluationPlugin.EvaluationPlugin);
      expect(plugin.current()?.rubric).toBe("Score this task");
      yield* Scope.close(scope, Exit.void);
      expect(plugin.current()).toBeUndefined();
    }),
  );

  it.effect("registers a release's thread kinds for its activation's lifetime", () =>
    Effect.gen(function* () {
      const builtin = { type: "builtin", localId: "chat", contractVersion: "1" } as const;
      const kinds = {
        ...release,
        format: 29,
        pluginId: "example/kinds",
        operations: [],
        contributions: [],
        artifacts: { node: release.artifacts.node },
        threadKinds: [
          {
            localId: "review",
            contractVersion: "1",
            configVersion: 1,
            routing: builtin,
            continuation: builtin,
            delegation: { type: "plugin" },
          },
        ],
      } satisfies FeaturePluginRelease;
      const layer = fixture({
        selected: { format: 1, plugins: [{ enabled: true, release: kinds }] },
        load: () =>
          Promise.resolve({
            featurePlugin: {
              pluginId: kinds.pluginId,
              releaseId: kinds.releaseId,
              hostApiVersion: kinds.hostApiVersion,
              target: "node",
              threadKinds: kinds.threadKinds.map((declaration) => ({
                declaration,
                delegation: () => ({ type: "allow" }),
                config: Schema.Struct({ label: Schema.String }),
              })),
              activate: Effect.succeed([]),
            },
          }),
      }).pipe(Layer.provideMerge(ThreadPolicyRegistry.layer));
      const scope = yield* Scope.fork(yield* Effect.scope);
      const context = yield* Layer.buildWithScope(layer, scope);
      const runtime = Context.get(context, FeatureRuntime);
      const registry = Context.get(context, ThreadPolicyRegistry.ThreadPolicyRegistry);
      const binding = {
        kind: { pluginId: kinds.pluginId, localId: "review", contractVersion: "1" },
        configVersion: 1,
        config: { label: "x" },
        revision: 1,
      };
      expect(runtime.catalog[0]?.available).toBe(true);
      const unsupported = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              {
                enabled: true,
                release: {
                  ...kinds,
                  previews: [{ localId: "screen", title: "Screen", version: "1" }],
                },
              },
            ],
          },
          load: () => Promise.reject(new Error("unsupported release")),
        }),
      );
      expect(unsupported.catalog).toEqual([
        {
          pluginId: kinds.pluginId,
          releaseId: kinds.releaseId,
          hostApiVersion: kinds.hostApiVersion,
          operations: [],
          available: false,
        },
      ]);
      const advertised = {
        pluginId: kinds.pluginId,
        releaseId: kinds.releaseId,
        hostApiVersion: kinds.hostApiVersion,
        operations: [],
        threadKinds: kinds.threadKinds,
      };
      const codec = Schema.fromJsonString(ServerFeaturePlugin);
      const entry = runtime.catalog[0]!;
      const wire = yield* Schema.encodeEffect(codec)(entry);
      expect(yield* Schema.decodeEffect(codec)(wire)).toEqual({
        ...advertised,
        available: true,
        generation: entry.generation,
      });
      expect(Object.isFrozen(entry.threadKinds?.[0]?.delegation)).toBe(true);
      const pin = yield* registry.resolve(binding);
      expect(pin.generation).toBe(runtime.catalog[0]?.generation);
      yield* Scope.close(scope, Exit.void);
      expect(pin.isCurrent()).toBe(false);
      expect((yield* registry.resolve(binding).pipe(Effect.flip)).reason).toBe("unavailable");
      for (const enabled of [false, true]) {
        const unavailable = yield* build(
          fixture({
            selected: { format: 1, plugins: [{ enabled, release: kinds }] },
            load: () => Promise.reject(new Error("private loader diagnostic")),
          }).pipe(Layer.provide(ThreadPolicyRegistry.layer)),
        );
        expect(unavailable.catalog).toEqual([
          {
            ...advertised,
            available: false,
            ...(enabled && { startup: { status: "failed", phase: "load", canRetry: false } }),
          },
        ]);
        // The module cache keeps code that threw, so loading it again cannot help.
        expect(yield* unavailable.retry(kinds.pluginId)).toBe("unavailable");
      }
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["none", 1],
    ["migration", 1],
    ["activation", 1],
    ["activation", 2],
  ] as const)(
    "admits state before activation and retains committed data (failure: %s, reader floor: %s)",
    ([failure, minimumReaderVersion]) =>
      Effect.gen(function* () {
        const stateStore = yield* FeatureStateStore.FeatureStateStore;
        const migration = {
          id: "initial",
          checksum: "a".repeat(64),
          fromVersion: 0,
          toVersion: 1,
        };
        const previousState: FeatureStateDeclaration = {
          scope: "environment",
          namespace: "example.stateful-context",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [migration],
        };
        const previousRelease: FeaturePluginRelease = {
          ...release,
          format: 2,
          pluginId: "example/stateful",
          releaseId: "stateful-v1",
          state: previousState,
        };
        const previousImplementation: FeatureStateImplementation = {
          declaration: previousState,
          schema: Schema.Struct({ preference: Schema.String }),
          migrations: [{ ...migration, migrate: () => Effect.succeed({ preference: "retained" }) }],
        };
        yield* stateStore.prepare(previousRelease, previousImplementation);
        const upgrade = {
          id: "upgrade",
          checksum: "b".repeat(64),
          fromVersion: 1,
          toVersion: 2,
        };
        const state: FeatureStateDeclaration = {
          ...previousState,
          schemaVersion: 2,
          minimumReaderVersion,
          migrations: [migration, upgrade],
        };
        const statefulRelease: FeaturePluginRelease = {
          ...previousRelease,
          releaseId: "stateful-v2",
          state,
        };
        const upgradedValue = { preference: "retained", future: "Written by version two" };
        const activationSnapshots: unknown[] = [];
        const implementation: FeatureStateImplementation = {
          declaration: state,
          schema: Schema.Struct({ preference: Schema.String, future: Schema.String }),
          migrations: [
            ...previousImplementation.migrations,
            {
              ...upgrade,
              migrate: () =>
                Effect.succeed(failure === "migration" ? { unexpected: "invalid" } : upgradedValue),
            },
          ],
        };
        const runtime = yield* build(
          fixture({
            stateStore,
            selected: {
              format: 1,
              plugins: [
                { enabled: true, release: statefulRelease },
                { enabled: true, release },
              ],
            },
            load: (selected) =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  ...(selected.pluginId === statefulRelease.pluginId
                    ? {
                        state: implementation,
                        activate: Effect.gen(function* () {
                          const admitted = yield* FeatureState;
                          activationSnapshots.push(admitted.snapshot);
                          if (failure === "activation") {
                            return yield* Effect.fail({
                              _tag: "FixtureActivationFailure" as const,
                            });
                          }
                          return [readContext];
                        }),
                      }
                    : { activate: Effect.succeed([readContext]) }),
                },
              }),
          }),
        );
        expect(activationSnapshots).toEqual(
          failure === "migration"
            ? []
            : [
                expect.objectContaining({
                  pluginId: "example/stateful",
                  namespace: "example.stateful-context",
                  schemaVersion: 2,
                  value: { preference: "retained", future: "Written by version two" },
                }),
              ],
        );
        expect(
          runtime.catalog.find((entry) => entry.pluginId === statefulRelease.pluginId),
        ).toMatchObject({
          available: failure === "none",
        });
        const persisted = yield* stateStore.inspect(state.namespace);
        expect(persisted).toMatchObject(
          failure === "migration"
            ? { schemaVersion: 1, value: { preference: "retained" } }
            : { schemaVersion: 2, minimumReaderVersion, value: upgradedValue },
        );
        expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
          title: "Canonical thread",
        });
        if (failure === "activation") {
          const previousSnapshots: unknown[] = [];
          let loaded = false;
          const previousRuntime = yield* build(
            fixture({
              stateStore,
              selected: { format: 1, plugins: [{ enabled: true, release: previousRelease }] },
              load: () => {
                loaded = true;
                return Promise.resolve({
                  featurePlugin: {
                    pluginId: previousRelease.pluginId,
                    releaseId: previousRelease.releaseId,
                    hostApiVersion: previousRelease.hostApiVersion,
                    target: "node",
                    state: previousImplementation,
                    activate: Effect.gen(function* () {
                      const admitted = yield* FeatureState;
                      previousSnapshots.push(admitted.snapshot);
                      return [readContext];
                    }),
                  },
                });
              },
            }),
          );
          expect(loaded).toBe(minimumReaderVersion === 1);
          expect(previousRuntime.catalog).toMatchObject([
            { pluginId: previousRelease.pluginId, available: minimumReaderVersion === 1 },
          ]);
          expect(previousSnapshots).toEqual(minimumReaderVersion === 1 ? [persisted] : []);
          expect(yield* stateStore.inspect(state.namespace)).toEqual(persisted);
        }
      }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("retains stored preferences when a feature is disabled, absent or cannot load", () =>
    Effect.gen(function* () {
      const stateStore = yield* FeatureStateStore.FeatureStateStore;
      const migration = {
        id: "initial",
        checksum: "a".repeat(64),
        fromVersion: 0,
        toVersion: 1,
      };
      const state: FeatureStateDeclaration = {
        scope: "environment",
        namespace: "example.retained-context",
        schemaVersion: 1,
        minimumReaderVersion: 1,
        migrations: [migration],
      };
      const selected: FeaturePluginRelease = { ...release, format: 2, state };
      yield* stateStore.prepare(selected, {
        declaration: state,
        schema: Schema.Struct({ preference: Schema.String }),
        migrations: [
          {
            ...migration,
            migrate: () =>
              Effect.succeed({ preference: "saved", future: { keys: ["preserved", 2] } }),
          },
        ],
      });
      for (const phase of ["disabled", "absent", "missing", "different owner"] as const) {
        let loads = 0;
        const candidate =
          phase === "different owner" ? { ...selected, pluginId: "example/other" } : selected;
        const runtime = yield* build(
          fixture({
            stateStore,
            selected: {
              format: 1,
              plugins:
                phase === "absent" ? [] : [{ enabled: phase !== "disabled", release: candidate }],
            },
            load: () => {
              loads++;
              return Promise.reject(new Error("Artifact no longer exists"));
            },
          }),
        );
        expect(loads).toBe(phase === "missing" ? 1 : 0);
        expect(runtime.catalog).toEqual(
          phase === "absent"
            ? []
            : [expect.objectContaining({ pluginId: candidate.pluginId, available: false })],
        );
        expect((yield* stateStore.inspect(state.namespace))?.value).toEqual({
          preference: "saved",
          future: { keys: ["preserved", 2] },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("publishes ordered settings, screen placements and active navigation keywords", () =>
    Effect.gen(function* () {
      const read = {
        localId: "read-details",
        version: "1",
        scope: "environment",
        access: "read",
      } as const;
      const fields = [
        { kind: "boolean", id: "on", label: "On", default: false, scopes: ["environment"] },
      ];
      const pages = {
        ...release,
        format: 29,
        artifacts: {
          node: release.artifacts.node,
          web: {
            entry: `/federation/installed/${"a".repeat(64)}/web/mf-manifest.json`,
            expose: "./feature",
          },
        },
        operations: [read],
        screens: [
          {
            localId: "details",
            title: "Details",
            operationId: read.localId,
            placements: ["sidebar", "thread-actions", "composer-actions"],
          },
        ],
        contributions: [
          {
            kind: "navigation.page",
            localId: "guide",
            title: "Guide",
            order: 1,
            searchTerms: ["tutorial"],
          },
          { kind: "navigation.page", localId: "index", title: "Index", order: 2 },
          {
            kind: "settings.page",
            localId: "prefs",
            title: "Preferences",
            order: 3,
            searchTerms: ["options"],
            fields,
          },
          { kind: "settings.page", localId: "more", title: "More", order: 4, fields },
          { kind: "settings.page", localId: "basic", title: "Basic", order: 4, fields },
          {
            kind: "settings.page",
            localId: "web",
            title: "Web",
            order: 1,
            after: ["example/context/basic"],
            before: ["example/context/prefs"],
            searchTerms: ["web only"],
          },
        ],
      };
      const runtime = yield* build(
        fixture({
          activate: Effect.succeed([
            implementFeatureOperation(defineFeatureScreenOperation(read), () =>
              Effect.succeed({ sections: [] }),
            ),
          ]),
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release: pages },
              { enabled: false, release: { ...pages, pluginId: "example/disabled" } },
              { enabled: true, release: { ...pages, pluginId: "example/mismatched" } },
            ],
          },
        }),
      );
      const codec = Schema.fromJsonString(Schema.Array(ServerFeaturePlugin));
      const wire = yield* Schema.encodeEffect(codec)(runtime.catalog);
      const [active, disabled, failed] = yield* Schema.decodeEffect(codec)(wire);
      expect(active?.available).toBe(true);
      expect(active?.navigationPageSearchTerms).toEqual({ "example/context/guide": ["tutorial"] });
      expect(active?.screens).toEqual(pages.screens);
      expect(active?.webInventory).toBe("a".repeat(64));
      expect(active?.settingsPages).toEqual([
        { id: "example/context/basic", title: "Basic", fields },
        {
          id: "example/context/prefs",
          title: "Preferences",
          searchTerms: ["options"],
          fields,
        },
        { id: "example/context/more", title: "More", fields },
      ]);
      for (const plugin of [disabled, failed]) {
        expect(plugin?.available).toBe(false);
        expect(plugin).not.toHaveProperty("navigationPageSearchTerms");
        expect(plugin).not.toHaveProperty("settingsPages");
        expect(plugin).not.toHaveProperty("screens");
        expect(plugin).not.toHaveProperty("webInventory");
      }
    }),
  );

  it.effect("pins an admitted release and derives the actor and thread context on the host", () =>
    Effect.gen(function* () {
      const runtime = yield* build(fixture());
      expect(runtime.catalog).toMatchObject([
        { available: true, releaseId: release.releaseId, operations: release.operations },
      ]);
      expect(runtime.catalog[0]).not.toHaveProperty("threadKinds");
      const result = yield* runtime.invoke(
        request(runtime, { input: { echo: "hello", sessionId: "forged", projectTitle: "forged" } }),
        principal,
      );
      expect(result).toEqual({
        requestId: "request:context",
        value: {
          title: "Canonical thread",
          project: "Canonical project",
          echo: "hello",
          sessionId: principal.sessionId,
        },
      });
      const other = yield* runtime.invoke(request(runtime), {
        ...principal,
        sessionId: "session:another-reader",
      });
      expect(other.value).toMatchObject({ sessionId: "session:another-reader" });
      for (const patch of [
        { releaseId: "context-v2" },
        { generation: "obsolete" },
        { operationVersion: "2" },
        { operationId: "undeclared" },
      ]) {
        expect(
          yield* runtime.invoke(request(runtime, patch), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "incompatible" });
      }
      expect(
        yield* runtime
          .invoke(request(runtime, { pluginId: "example/missing" }), principal)
          .pipe(Effect.flip),
      ).toMatchObject({ code: "unavailable" });
      expect(
        yield* runtime.invoke(request(runtime), { ...principal, scopes: [] }).pipe(Effect.flip),
      ).toMatchObject({ code: "forbidden" });
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "environment",
    "project",
    "thread",
    "missing-project",
    "deleted-thread",
  ] as const)("rejects the %s scope before entering a plugin handler", (kind) =>
    Effect.gen(function* () {
      let calls = 0;
      const runtime = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () =>
                Effect.sync(() => {
                  calls++;
                  return "unexpected invocation";
                }),
            },
          ]),
          ...(kind === "missing-project" ? { missingProject: true } : {}),
          deletedThread: kind === "deleted-thread",
        }),
      );
      const scope = {
        environmentId:
          kind === "environment" ? EnvironmentId.make("environment:other") : environmentId,
        projectId: kind === "project" ? otherProjectId : projectId,
        threadId: kind === "thread" ? ThreadId.make("thread:missing") : threadId,
      };
      expect(
        yield* runtime.invoke(request(runtime, { scope }), principal).pipe(Effect.flip),
      ).toMatchObject({ code: "invalid-scope" });
      expect(calls).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["success", "error"] as const)("rejects stale checkout %s after a move", (kind) =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const moved = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const handler = implementFeatureOperation(
        defineFeatureOperation({ ...definition, requiresCheckout: true }),
        (input) =>
          Effect.gen(function* () {
            const invocation = yield* FeatureInvocation;
            seen.push(invocation.checkout);
            if (input.echo === "pending") {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(moved);
              if (kind === "error") return yield* Effect.fail({ code: "not-ready" as const });
            }
            return { title: "result", echo: input.echo, sessionId: "", project: "" };
          }),
      );
      const context = yield* Layer.build(fixture({ activate: Effect.succeed([handler]) }));
      const runtime = Context.get(context, FeatureRuntime);
      const threads = Context.get(context, ProjectionStore.ProjectionStoreV2);
      const reader = { ...principal, scopes: [...principal.scopes, AuthFilesystemReadScope] };
      for (const scopes of [principal.scopes, [AuthFilesystemReadScope]]) {
        expect(
          yield* runtime.invoke(request(runtime), { ...principal, scopes }).pipe(Effect.flip),
        ).toMatchObject({ code: "forbidden" });
      }
      expect(seen).toEqual([]);
      const pending = yield* Effect.forkChild(
        runtime.invoke(request(runtime, { input: { echo: "pending" } }), reader),
      );
      yield* Deferred.await(started);
      const thread = yield* threads.getThread(threadId);
      const worktreePath = "/worktrees/linked";
      yield* threads.apply({
        id: EventId.make("event:thread:moved"),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: now,
        payload: { ...thread, worktreePath },
      });
      yield* Deferred.succeed(moved, undefined);
      expect(yield* Fiber.join(pending).pipe(Effect.flip)).toMatchObject({ code: "invalid-scope" });
      yield* runtime.invoke(
        request(runtime, {
          input: { echo: "hello", workspaceRoot: "/forged", worktreePath: "/forged" },
        }),
        reader,
      );
      yield* threads.apply({
        id: EventId.make("event:thread:archived"),
        type: "thread.archived",
        threadId,
        occurredAt: now,
        payload: { ...thread, worktreePath, archivedAt: now },
      });
      expect(yield* runtime.invoke(request(runtime), reader).pipe(Effect.flip)).toMatchObject({
        code: "invalid-scope",
      });
      expect(seen).toEqual([
        { workspaceRoot: `/workspace/${projectId}`, worktreePath: null },
        { workspaceRoot: `/workspace/${projectId}`, worktreePath },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("validates inputs before invocation and encodes only declared outputs and errors", () =>
    Effect.gen(function* () {
      let calls = 0;
      const runtime = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () =>
                Effect.sync(() => {
                  calls++;
                  return "unexpected invocation";
                }),
            },
          ]),
        }),
      );
      for (const input of [{ echo: 42 }, { echo: "x".repeat(PLUGIN_OPERATION_MAX_BYTES) }]) {
        expect(
          yield* runtime.invoke(request(runtime, { input }), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "invalid-input" });
      }
      for (const deadlineMs of [0, -1, 30_001, Number.POSITIVE_INFINITY]) {
        expect(
          yield* runtime.invoke(request(runtime, { deadlineMs }), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "invalid-input" });
      }
      expect(calls).toBe(0);
      const typedError = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () => Effect.fail({ code: "not-ready", privateDetail: "secret" }),
            },
          ]),
        }),
      );
      const error = yield* typedError.invoke(request(typedError), principal).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "plugin-error", pluginError: { code: "not-ready" } });
      expect(error.pluginError).not.toHaveProperty("privateDetail");
    }).pipe(Effect.scoped),
  );

  it.effect("reports an unavailable descendant read without exposing a plugin error", () =>
    Effect.gen(function* () {
      const handler = implementFeatureOperation(definition, () =>
        Effect.gen(function* () {
          const invocation = yield* FeatureInvocation;
          expect(invocation.readDescendantTool).toBeUndefined();
          return yield* new FeatureDomainReadError({ reason: "unavailable" });
        }),
      );
      const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) }));
      const error = yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "unavailable", retryable: false });
      expect(error.pluginError).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("runs input and output codec transformations at the invocation boundary", () =>
    Effect.gen(function* () {
      const transformed = defineFeatureOperation({
        ...definition,
        input: Schema.Struct({ count: Schema.NumberFromString }),
        output: Schema.Struct({ count: Schema.NumberFromString }),
      });
      const handler = implementFeatureOperation(transformed, ({ count }) =>
        Effect.succeed({ count: count + 1 }),
      );
      const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) }));
      expect(yield* runtime.invoke(request(runtime, { input: { count: "2" } }), principal)).toEqual(
        { requestId: "request:context", value: { count: "3" } },
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each(["output", "exception", "error"] as const)("sanitizes an unexpected %s", (kind) =>
    Effect.gen(function* () {
      const handler: FeatureOperationHandler = {
        ...readContext,
        handle: () =>
          kind === "exception"
            ? Effect.die(new Error("credential=private"))
            : kind === "error"
              ? Effect.fail({ privateDetail: "credential=private" })
              : Effect.succeed({ privateDetail: "credential=private" }),
      };
      const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) }));
      const error = yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "internal", retryable: false });
      expect(error).not.toHaveProperty("cause");
      expect(error).not.toHaveProperty("pluginError");
    }).pipe(Effect.scoped),
  );

  it.effect("closes partial activations and publishes no partial operation catalog", () =>
    Effect.gen(function* () {
      let finalized = 0;
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const runtime = yield* build(
        fixture({
          activate: Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalized++;
            }),
          ).pipe(Effect.as([])),
        }),
      ).pipe(Scope.provide(host));
      expect(runtime.catalog).toMatchObject([{ available: false }]);
      expect(runtime.catalog[0]?.generation).toBeUndefined();
      expect(finalized).toBe(1);
      expect(yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip)).toMatchObject({
        code: "unavailable",
      });
      yield* Scope.close(host, Exit.void);
      expect(finalized).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps inspectable releases out of Node loading and state ownership", () =>
    Effect.gen(function* () {
      const stateStore = yield* FeatureStateStore.FeatureStateStore;
      const unsupported = {
        ...release,
        format: 28,
        pluginId: "example/unsupported",
        operations: [
          { localId: "project-context", version: "1", scope: "project", access: "read" },
        ],
        state: {
          scope: "environment",
          namespace: "example.unsupported",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [{ id: "initial", checksum: "a".repeat(64), fromVersion: 0, toVersion: 1 }],
        },
      } satisfies FeaturePluginRelease;
      const loads: string[] = [];
      const runtime = yield* build(
        fixture({
          stateStore,
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release: unsupported },
              { enabled: true, release },
            ],
          },
          load: (selected) => {
            loads.push(selected.pluginId);
            return Promise.resolve({
              featurePlugin: {
                pluginId: selected.pluginId,
                releaseId: selected.releaseId,
                hostApiVersion: selected.hostApiVersion,
                target: "node",
                activate: Effect.succeed([readContext]),
              },
            });
          },
        }),
      );
      expect(loads).toEqual([release.pluginId]);
      expect(runtime.catalog).toMatchObject([
        { pluginId: unsupported.pluginId, available: false, operations: [] },
        { pluginId: release.pluginId, available: true },
      ]);
      yield* stateStore.reserve({
        format: 1,
        plugins: [{ enabled: true, release: { ...release, format: 2, state: unsupported.state } }],
      });
      expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
        title: "Canonical thread",
      });
    }).pipe(Effect.provide(stateStorageLayer()), Effect.scoped),
  );

  it.effect("rejects duplicate ownership before any artifact is loaded", () =>
    Effect.gen(function* () {
      let loads = 0;
      const result = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release },
              { enabled: true, release },
            ],
          },
          load: () => {
            loads++;
            return Promise.resolve({});
          },
        }),
      ).pipe(Effect.flip);
      expect(result._tag).toBe("FeaturePluginSelectionError");
      expect(loads).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps another selected feature callable after activation and cleanup both fail", () =>
    Effect.gen(function* () {
      const failedRelease = { ...release, pluginId: "example/failed" };
      const cleanups: string[] = [];
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const runtime = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release: failedRelease },
              { enabled: true, release },
            ],
          },
          load: (selected) =>
            Promise.resolve({
              featurePlugin: {
                pluginId: selected.pluginId,
                releaseId: selected.releaseId,
                hostApiVersion: selected.hostApiVersion,
                target: "node",
                activate:
                  selected.pluginId === failedRelease.pluginId
                    ? Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("failed");
                        }).pipe(Effect.andThen(Effect.die(new Error("Failed candidate cleanup")))),
                      ).pipe(Effect.andThen(Effect.die(new Error("Failed candidate activation"))))
                    : Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("healthy");
                        }),
                      ).pipe(Effect.as([readContext])),
              },
            }),
        }),
      ).pipe(Scope.provide(host));
      expect(runtime.catalog.map(({ pluginId, available }) => ({ pluginId, available }))).toEqual([
        { pluginId: failedRelease.pluginId, available: false },
        { pluginId: release.pluginId, available: true },
      ]);
      expect(cleanups).toEqual(["failed"]);
      expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
        title: "Canonical thread",
      });
      expect(
        yield* runtime
          .invoke(request(runtime, { pluginId: failedRelease.pluginId }), principal)
          .pipe(Effect.flip),
      ).toMatchObject({ code: "unavailable" });
      yield* Scope.close(host, Exit.void);
      expect(cleanups).toEqual(["failed", "healthy"]);
    }).pipe(Effect.scoped),
  );

  it.effect("closes admission and runs every remaining finalizer when plugin cleanup fails", () =>
    Effect.gen(function* () {
      const failingRelease = { ...release, pluginId: "example/cleanup-failure" };
      const cleanups: string[] = [];
      const admission: string[] = [];
      let runtime: FeatureRuntime["Service"] | undefined;
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      runtime = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release },
              { enabled: true, release: failingRelease },
            ],
          },
          load: (selected) =>
            Promise.resolve({
              featurePlugin: {
                pluginId: selected.pluginId,
                releaseId: selected.releaseId,
                hostApiVersion: selected.hostApiVersion,
                target: "node",
                activate:
                  selected.pluginId === failingRelease.pluginId
                    ? Effect.gen(function* () {
                        yield* Effect.addFinalizer(() =>
                          Effect.sync(() => {
                            cleanups.push("remaining");
                          }),
                        );
                        yield* Effect.addFinalizer(() =>
                          Effect.gen(function* () {
                            if (runtime === undefined)
                              return yield* Effect.die(new Error("Runtime was never published"));
                            const state = yield* runtime.invoke(request(runtime), principal).pipe(
                              Effect.match({
                                onFailure: (error) => error.code,
                                onSuccess: () => "open",
                              }),
                            );
                            admission.push(state);
                            cleanups.push("failing");
                            return yield* Effect.die(new Error("Plugin cleanup failed"));
                          }),
                        );
                        return [readContext];
                      })
                    : Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("healthy");
                        }),
                      ).pipe(Effect.as([readContext])),
              },
            }),
        }),
      ).pipe(Scope.provide(host));
      for (const pluginId of [release.pluginId, failingRelease.pluginId]) {
        expect(
          (yield* runtime.invoke(request(runtime, { pluginId }), principal)).value,
        ).toMatchObject({ title: "Canonical thread" });
      }
      yield* Scope.close(host, Exit.void).pipe(Effect.exit);
      expect(admission).toEqual(["unavailable"]);
      expect([...cleanups].sort()).toEqual(["failing", "healthy", "remaining"]);
      for (const plugin of runtime.catalog) {
        expect(
          yield* runtime
            .invoke(request(runtime, { pluginId: plugin.pluginId }), principal)
            .pipe(Effect.flip),
        ).toMatchObject({ code: "unavailable" });
      }
      yield* Scope.close(host, Exit.void).pipe(Effect.exit);
      expect(cleanups).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["releaseId", "hostApiVersion"] as const)(
    "rejects a provider/feature %s mismatch before loading the feature",
    (field) =>
      Effect.gen(function* () {
        let loads = 0;
        const runtime = yield* build(
          fixture({
            providerPlugins: [{ ...release, [field]: "different" }],
            load: () => {
              loads++;
              return Promise.resolve({});
            },
          }),
        );
        expect(runtime.catalog[0]?.available).toBe(false);
        expect(loads).toBe(0);
        expect(yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("admits a feature whose identity and release match its provider contribution", () =>
    Effect.gen(function* () {
      const runtime = yield* build(fixture({ providerPlugins: [release] }));
      const result = yield* runtime.invoke(request(runtime), principal);
      expect(result.value).toMatchObject({
        title: "Canonical thread",
        project: "Canonical project",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("finds a companion set up since the failed start and names what was wrong", () =>
    Effect.gen(function* () {
      const files = {
        manifestPath: "/approved/lock.json",
        directory: "/approved/files",
        manifestSha256: "a".repeat(64),
      };
      const logs = captureLogs();
      const asked: string[] = [];
      let companion: FeatureCompanionLookup = { problem: "Set it up.", repair: "Repair it." };
      let damaged = true;
      const runtime = yield* build(
        fixture({
          activate: Effect.gen(function* () {
            const received = yield* FeatureCompanion;
            if (!received) return yield* Effect.die("No companion.");
            expect(received).toEqual(files);
            if (damaged)
              return yield* Effect.fail(new FeatureResourceError({ code: "integrity" }) as never);
            return [readContext];
          }),
        }).pipe(
          Layer.provide(
            Layer.succeed(FeatureCompanions, (pluginId) =>
              Effect.sync(() => {
                asked.push(pluginId);
                return companion;
              }),
            ),
          ),
          Layer.provide(logs.layer),
        ),
      );
      const settled = (available: boolean) =>
        runtime.catalogChanges.pipe(
          Stream.filter(([plugin]) =>
            available ? plugin!.available : plugin!.startup?.canRetry === true,
          ),
          Stream.runHead,
        );
      yield* settled(false);
      companion = { files, repair: "Repair it." };
      yield* runtime.retry(release.pluginId);
      yield* settled(false);
      damaged = false;
      yield* runtime.retry(release.pluginId);
      yield* settled(true);
      expect(new Set(asked)).toEqual(new Set([release.pluginId]));
      const problems = logs.logged.flatMap((entry) =>
        Array.isArray(entry) && entry[0] === "Feature plugin is unavailable"
          ? [entry[1].problem]
          : [],
      );
      expect(problems).toEqual(["Set it up.", "Repair it."]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not expose the host's state store to the remote during activation", () =>
    Effect.gen(function* () {
      const runtime = yield* build(
        fixture({
          activate: Effect.gen(function* () {
            const store = yield* Effect.serviceOption(FeatureStateStore.FeatureStateStore);
            expect(store._tag).toBe("None");
            yield* FeatureState;
            return [readContext];
          }),
        }),
      );
      expect(runtime.catalog[0]?.available).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("records remote handler spans in the host trace without the host's live span", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const traced = implementFeatureOperation(definition, (input) =>
        Effect.succeed({ title: "", project: "", echo: input.echo, sessionId: "" }).pipe(
          Effect.withSpan("Remote.read"),
        ),
      );
      const runtime = yield* build(fixture({ activate: Effect.succeed([traced]) }));
      yield* runtime
        .invoke(request(runtime), principal)
        .pipe(Effect.withSpan("Host.invoke"), Effect.withTracer(tracer));
      const host = spans.find((span) => span.name === "Host.invoke");
      const remote = spans.find((span) => span.name === "Remote.read");
      expect(remote?.traceId).toBe(host?.traceId);
      expect(remote?.parent).toMatchObject({ value: { _tag: "ExternalSpan" } });
    }).pipe(Effect.scoped),
  );

  it.effect("a slow plugin starts once in the background and becomes available", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let activated = 0;
      const activation = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
        Effect.andThen(
          Effect.sync(() => {
            activated++;
            return [readContext];
          }),
        ),
      );
      const { logged, layer } = captureLogs();
      const fiber = yield* Effect.forkChild(
        build(fixture({ activate: activation })).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = yield* Fiber.join(fiber);
      expect(runtime.catalog[0]).toMatchObject({
        available: false,
        startup: { status: "starting", phase: "activate", canRetry: false },
      });
      expect(yield* runtime.retry(release.pluginId)).toBe("started");
      yield* TestClock.adjust(5_000);
      yield* Deferred.succeed(resume, undefined);
      yield* catalogWhere(runtime, ({ available }) => available);
      expect(activated).toBe(1);
      expect(runtime.catalog[0]?.startup).toBeUndefined();
      expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
        title: "Canonical thread",
      });
      const aboutPlugin = logged.filter((message) => String(message).includes("Feature plugin"));
      expect(aboutPlugin).toEqual([
        [
          "Feature plugin is still starting",
          { pluginId: release.pluginId, phase: "activate", elapsedMs: 10_000 },
        ],
        [
          "Feature plugin became available after startup",
          { pluginId: release.pluginId, durationMs: 15_000 },
        ],
      ]);
    }).pipe(Effect.scoped),
  );

  describe("whether the distribution's default thread type can run", () => {
    const builtin = { type: "builtin", localId: "chat", contractVersion: "1" } as const;
    const declaration = {
      localId: "review",
      contractVersion: "1",
      configVersion: 1,
      routing: builtin,
      continuation: builtin,
    };
    const kindRelease = {
      ...release,
      format: 29,
      operations: [],
      contributions: [],
      artifacts: { node: release.artifacts.node },
      threadKinds: [declaration],
    } satisfies FeaturePluginRelease;
    const defaultThreadPolicySelection = {
      kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
      configVersion: 1,
      config: {},
    };
    const loadKind = (activate: Effect.Effect<ReadonlyArray<FeatureOperationHandler>>) => ({
      featurePlugin: {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "node",
        activate,
        threadKinds: [{ declaration, config: Schema.Struct({}) }],
      },
    });
    const start = (
      load: FeatureRemoteLoader,
      plugins: ReadonlyArray<FeaturePluginRelease> = [kindRelease],
    ) =>
      Layer.build(
        fixture({
          load,
          selected: {
            format: 2,
            plugins: plugins.map((entry) => ({ enabled: true, release: entry })),
            defaultThreadPolicySelection,
          },
        }).pipe(Layer.provideMerge(ThreadPolicyRegistry.layer)),
      ).pipe(
        Effect.map((context) => ({
          runtime: Context.get(context, FeatureRuntime),
          /** What a new thread that uses the default gets. */
          newThread: Context.get(
            context,
            ThreadPolicyRegistry.ThreadPolicyRegistry,
          ).resolveDistributionDefault.pipe(
            Effect.match({ onSuccess: () => "created", onFailure: ({ reason }) => reason }),
          ),
        })),
      );

    it.effect("is unknown during a slow start, then true without a restart", () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const activation = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.as([]),
        );
        const fiber = yield* Effect.forkChild(start(() => Promise.resolve(loadKind(activation))));
        yield* Deferred.await(started);
        yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
        const { runtime, newThread } = yield* Fiber.join(fiber);
        expect(yield* runtime.distributionThreadPolicyDefaultAvailable).toBeUndefined();
        expect(yield* newThread).toBe("unavailable");
        yield* Deferred.succeed(resume, undefined);
        yield* catalogWhere(runtime, ({ available }) => available);
        expect(yield* runtime.distributionThreadPolicyDefaultAvailable).toBe(true);
        expect(yield* newThread).toBe("created");
      }).pipe(Effect.scoped),
    );

    it.effect("is false after a failure, unknown during a retry, then true", () =>
      Effect.gen(function* () {
        const resume = yield* Deferred.make<void>();
        let attempts = 0;
        const activation = Effect.suspend(() =>
          ++attempts === 1
            ? Effect.die("Fixture failure")
            : Deferred.await(resume).pipe(Effect.as([])),
        );
        const { runtime, newThread } = yield* start(() => Promise.resolve(loadKind(activation)));
        yield* catalogWhere(runtime, ({ startup }) => startup?.canRetry === true);
        expect(yield* runtime.distributionThreadPolicyDefaultAvailable).toBe(false);
        expect(yield* newThread).toBe("unavailable");
        expect(yield* runtime.retry(release.pluginId)).toBe("started");
        expect(yield* runtime.distributionThreadPolicyDefaultAvailable).toBeUndefined();
        yield* Deferred.succeed(resume, undefined);
        yield* catalogWhere(runtime, ({ available }) => available);
        expect(yield* runtime.distributionThreadPolicyDefaultAvailable).toBe(true);
        expect(yield* newThread).toBe("created");
      }).pipe(Effect.scoped),
    );

    it.effect("is unknown while a needed plugin starts, and false once that one fails", () =>
      Effect.gen(function* () {
        const token = {
          id: "test/counter",
          version: "1",
          scope: "project",
          target: "node",
        } as const;
        const { threadKinds: _threadKinds, ...plain } = kindRelease;
        const provider = {
          ...plain,
          pluginId: "example/provider",
          providedServices: [{ localId: "counter", token }],
        } satisfies FeaturePluginRelease;
        const consumer = {
          ...kindRelease,
          requiredServices: [{ localId: "counter", token, providers: [provider.pluginId] }],
        } satisfies FeaturePluginRelease;
        const loading = yield* Deferred.make<void>();
        const held = Promise.withResolvers<never>();
        const fiber = yield* Effect.forkChild(
          start(
            ({ pluginId }) => {
              if (pluginId === release.pluginId)
                return Promise.resolve(loadKind(Effect.succeed([])));
              Deferred.doneUnsafe(loading, Effect.void);
              return held.promise;
            },
            [provider, consumer],
          ),
        );
        yield* Deferred.await(loading);
        yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
        const { runtime } = yield* Fiber.join(fiber);
        expect(runtime.catalog.map(({ startup }) => startup?.status)).toEqual([
          "starting",
          "waiting",
        ]);
        expect(yield* runtime.distributionThreadPolicyDefaultAvailable).toBeUndefined();
        held.reject(new Error("Fixture offline"));
        yield* catalogWhere(runtime, ({ startup }) => startup?.status === "failed");
        expect(yield* runtime.distributionThreadPolicyDefaultAvailable).toBe(false);
      }).pipe(Effect.scoped),
    );
  });

  it.effect("stops a stuck plugin at the limit and starts it again only when asked", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let activated = 0;
      let finalized = 0;
      const activation = Effect.suspend(() => {
        activated++;
        if (activated > 1) return Effect.succeed([readContext]);
        return Effect.addFinalizer(() =>
          Effect.sync(() => {
            finalized++;
          }),
        ).pipe(Effect.andThen(Deferred.succeed(started, undefined)), Effect.andThen(Effect.never));
      });
      const { logged, layer } = captureLogs();
      const fiber = yield* Effect.forkChild(
        build(fixture({ activate: activation })).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = yield* Fiber.join(fiber);
      expect(finalized).toBe(0);
      yield* TestClock.adjust(FEATURE_PLUGIN_START_LIMIT_MS);
      yield* catalogWhere(runtime, ({ startup }) => startup?.canRetry === true);
      expect(runtime.catalog[0]).toMatchObject({ available: false, startup: { status: "failed" } });
      expect(logged).toContainEqual([
        "Feature plugin is unavailable",
        {
          pluginId: release.pluginId,
          phase: "activate",
          reason: "startup-timeout",
          durationMs: FEATURE_PLUGIN_START_LIMIT_MS,
        },
      ]);
      yield* TestClock.adjust("1 hour");
      expect({ activated, finalized }).toEqual({ activated: 1, finalized: 1 });
      yield* Effect.all([runtime.retry(release.pluginId), runtime.retry(release.pluginId)], {
        concurrency: "unbounded",
      });
      yield* catalogWhere(runtime, ({ available }) => available);
      expect(activated).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("names a failed activation without logging the plugin's own error", () =>
    Effect.gen(function* () {
      const { logged, layer } = captureLogs();
      const runtime = yield* build(
        fixture({ activate: Effect.die({ privateDetail: "secret" }) }),
      ).pipe(Effect.provide(layer));
      expect(runtime.catalog[0]?.startup?.status).toBe("failed");
      expect(logged).toContainEqual([
        "Feature plugin is unavailable",
        expect.objectContaining({ phase: "activate", reason: "activation-failed" }),
      ]);
      expect(JSON.stringify(logged)).not.toContain("secret");
    }).pipe(Effect.scoped),
  );

  it.effect.each(["load", "activate", "retry"] as const)(
    "never publishes a plugin whose saved release changed during its %s",
    (during) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let saved = true;
        let activated = 0;
        let finalized = 0;
        const hold = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );
        const activation = Effect.gen(function* () {
          activated++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalized++;
            }),
          );
          if (during === "retry") return yield* Effect.die("Activation failed");
          yield* hold;
          return [readContext];
        });
        const featurePlugin = {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          hostApiVersion: release.hostApiVersion,
          target: "node",
          activate: activation,
        };
        const loading = Promise.withResolvers<unknown>();
        const fiber = yield* Effect.forkChild(
          build(
            fixture({
              load: () => {
                if (during !== "load") return Promise.resolve({ featurePlugin });
                Deferred.doneUnsafe(started, Effect.void);
                return loading.promise;
              },
            }),
          ).pipe(Effect.provideService(FeatureSelectionCheck, () => Effect.sync(() => saved))),
        );
        if (during !== "retry") yield* Deferred.await(started);
        if (during !== "retry") yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
        const runtime = yield* Fiber.join(fiber);
        saved = false;
        if (during === "retry") {
          yield* catalogWhere(runtime, ({ startup }) => startup?.canRetry === true);
          expect(yield* runtime.retry(release.pluginId)).toBe("changed");
        }
        yield* Deferred.succeed(resume, undefined);
        loading.resolve({ featurePlugin });
        yield* catalogWhere(runtime, ({ startup }) => startup?.status === "changed");
        expect(runtime.catalog[0]?.available).toBe(false);
        expect(activated).toBe(during === "load" ? 0 : 1);
        expect(yield* runtime.retry(release.pluginId)).toBe("changed");
        yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
        expect(finalized).toBe(activated);
      }).pipe(Effect.scoped),
  );

  const loadable = (activate: unknown = Effect.succeed([readContext])) => ({
    featurePlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      activate,
    },
  });

  const commandFixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const service = yield* AgentCommands.make({ stateDir, selected: true });
    const folder = service.prepareEnvironment({ PATH: "" }).T3_AGENT_COMMANDS_DIR!;
    const command = {
      ...loadable().featurePlugin,
      agentCommands: {
        programs: { first: "", second: "" },
        reviewShellCommand: () => "active",
      },
    };
    const selected = { ...release, format: 29, agentCommands: ["first", "second"] };
    const visible = fs.readDirectory(folder).pipe(
      Effect.map((names) => names.filter((name) => !name.startsWith(".")).length),
      Effect.orDie,
    );
    return { fs, path, folder, service, command, selected, visible };
  });

  it.effect("exposes commands only between publication and the start of host cleanup", () =>
    Effect.gen(function* () {
      const { service, command, selected, visible } = yield* commandFixture;
      const blocker = { ...release, pluginId: "example/blocker", releaseId: "blocker-v1" };
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const host = yield* Scope.fork(yield* Effect.scope);
      let before: number | undefined;
      const runtime = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [selected, blocker].map((release) => ({ enabled: true, release })),
          },
          load: (entry) =>
            Promise.resolve({
              featurePlugin:
                entry.pluginId === selected.pluginId
                  ? command
                  : {
                      ...loadable().featurePlugin,
                      pluginId: blocker.pluginId,
                      releaseId: blocker.releaseId,
                      activate: Effect.gen(function* () {
                        before = yield* visible;
                        yield* Effect.addFinalizer(() =>
                          Deferred.succeed(entered, undefined).pipe(
                            Effect.andThen(Deferred.await(resume)),
                          ),
                        );
                        return [readContext];
                      }),
                    },
            }),
        }),
      ).pipe(Scope.provide(host), Effect.provideService(AgentCommands.AgentCommands, service));
      const live = yield* visible;
      const close = yield* Effect.forkChild(Scope.close(host, Exit.void));
      yield* Deferred.await(entered);
      const during = yield* visible.pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
      yield* Fiber.join(close);
      expect(runtime.catalog[0]?.available).toBe(true);
      expect([before, live, during]).toEqual([0, 2, 0]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("withdraws a partial command publication and allows a clean retry", () =>
    Effect.gen(function* () {
      const { fs, path, folder, service, command, selected, visible } = yield* commandFixture;
      const obstacle = path.join(folder, path.sep === "/" ? "second" : "second.cmd");
      yield* fs.makeDirectory(obstacle);
      const runtime = yield* build(
        fixture({
          selected: { format: 1, plugins: [{ enabled: true, release: selected }] },
          load: () => Promise.resolve({ featurePlugin: command }),
        }),
      ).pipe(Effect.provideService(AgentCommands.AgentCommands, service));
      expect(runtime.catalog[0]?.startup).toMatchObject({ status: "failed", canRetry: true });
      expect(yield* fs.readDirectory(folder)).toEqual([path.basename(obstacle)]);
      expect(service.reviewShellCommand?.("first")).toBeUndefined();
      yield* fs.remove(obstacle, { recursive: true });
      expect(yield* runtime.retry(release.pluginId)).toBe("started");
      yield* catalogWhere(runtime, (entry) => entry.available);
      expect(yield* visible).toBe(2);
      expect(service.reviewShellCommand?.("first")).toBe("active");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "asks for a restart once loading passed the limit, whatever the import does later",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const loading = Promise.withResolvers<unknown>();
        let loads = 0;
        const fiber = yield* Effect.forkChild(
          build(
            fixture({
              load: () => {
                loads++;
                Deferred.doneUnsafe(started, Effect.void);
                return loading.promise;
              },
            }),
          ),
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
        const runtime = yield* Fiber.join(fiber);
        yield* TestClock.adjust(FEATURE_PLUGIN_START_LIMIT_MS);
        yield* catalogWhere(runtime, ({ startup }) => startup?.status === "failed");
        const restartOnly = { status: "failed", phase: "load", canRetry: false };
        yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
        expect(runtime.catalog[0]?.startup).toEqual(restartOnly);
        loading.reject(new Error("private late failure"));
        yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
        expect(runtime.catalog[0]?.startup).toEqual(restartOnly);
        expect(yield* runtime.retry(release.pluginId)).toBe("unavailable");
        expect(loads).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["while it started", "after it started"] as const)(
    "never publishes a plugin changed before the server is up (%s)",
    (when) =>
      Effect.gen(function* () {
        const closing = yield* Deferred.make<void>();
        let saved = when === "after it started";
        let reads = 0;
        const activate = Effect.addFinalizer(() => Deferred.succeed(closing, undefined)).pipe(
          Effect.as([readContext]),
        );
        const runtime = yield* build(
          fixture({ load: () => Promise.resolve(loadable(activate)) }),
        ).pipe(
          Effect.provideService(FeatureSelectionCheck, () =>
            Effect.sync(() => {
              // Loading, activating and its result read the selection first; then it changes.
              if (saved && ++reads > 3) saved = false;
              return saved;
            }),
          ),
        );
        expect(runtime.catalog[0]).toMatchObject({
          available: false,
          startup: { status: "changed", canRetry: false },
        });
        expect(runtime.tools).toEqual([]);
        if (when === "after it started") yield* Deferred.await(closing);
        expect(yield* runtime.retry(release.pluginId)).toBe("changed");
      }).pipe(Effect.scoped),
  );

  it.effect("withdraws Try again once the failed plugin's saved release changed", () =>
    Effect.gen(function* () {
      let saved = true;
      const runtime = yield* build(
        fixture({ load: () => Promise.resolve(loadable(Effect.die("Activation failed"))) }),
      ).pipe(Effect.provideService(FeatureSelectionCheck, () => Effect.sync(() => saved)));
      yield* catalogWhere(runtime, ({ startup }) => startup?.canRetry === true);
      yield* TestClock.adjust("1 minute");
      expect(runtime.catalog[0]?.startup?.canRetry).toBe(true);
      saved = false;
      yield* TestClock.adjust("5 seconds");
      expect(runtime.catalog[0]?.startup).toMatchObject({ status: "changed", canRetry: false });
    }).pipe(Effect.scoped),
  );

  it.effect("does not load a plugin whose retry was still pending at shutdown", () =>
    Effect.gen(function* () {
      const stateStore = yield* FeatureStateStore.FeatureStateStore;
      const checking = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const scope = yield* Scope.make();
      let failing = true;
      let hold = false;
      let loads = 0;
      const stateful = {
        ...release,
        format: 29,
        state: {
          scope: "environment",
          namespace: "example.late-retry",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [{ id: "initial", checksum: "a".repeat(64), fromVersion: 0, toVersion: 1 }],
        },
      } satisfies FeaturePluginRelease;
      const runtime = Context.get(
        yield* Layer.buildWithScope(
          fixture({
            stateStore: {
              ...stateStore,
              reserve: (input) =>
                Effect.suspend(() =>
                  failing ? Effect.die("The store is busy") : stateStore.reserve(input),
                ),
            },
            selected: { format: 1, plugins: [{ enabled: true, release: stateful }] },
            load: () => {
              loads++;
              return Promise.resolve(loadable());
            },
          }),
          scope,
        ).pipe(
          Effect.provideService(FeatureSelectionCheck, () =>
            Effect.suspend(() =>
              hold
                ? Deferred.succeed(checking, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.as(true),
                  )
                : Effect.succeed(true),
            ),
          ),
        ),
        FeatureRuntime,
      );
      yield* catalogWhere(runtime, ({ startup }) => startup?.canRetry === true);
      failing = false;
      hold = true;
      const retry = yield* Effect.forkChild(runtime.retry(release.pluginId));
      yield* Deferred.await(checking);
      yield* Scope.close(scope, Exit.void);
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(retry)).toBe("unavailable");
      yield* TestClock.adjust("1 second");
      expect(loads).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("offers a retry again when its caller goes away mid-claim", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      let hold = false;
      let attempts = 0;
      const runtime = yield* build(
        fixture({
          activate: Effect.suspend(() =>
            ++attempts === 1 ? Effect.die("Fixture failure") : Effect.succeed([readContext]),
          ),
        }),
      ).pipe(
        Effect.provideService(FeatureSelectionCheck, () =>
          Effect.suspend(() =>
            hold
              ? Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(true),
          ),
        ),
      );
      yield* catalogWhere(runtime, ({ startup }) => startup?.canRetry === true);
      hold = true;
      const abandoned = yield* Effect.forkChild(runtime.retry(release.pluginId));
      yield* Deferred.await(checking);
      yield* Fiber.interrupt(abandoned);
      expect(runtime.catalog[0]?.startup).toMatchObject({ status: "failed", canRetry: true });
      hold = false;
      expect(yield* runtime.retry(release.pluginId)).toBe("started");
      yield* catalogWhere(runtime, ({ available }) => available);
      expect(attempts).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("does not activate after the host closes during a state migration", () =>
    Effect.gen(function* () {
      const stateStore = yield* FeatureStateStore.FeatureStateStore;
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const migration = {
        id: "initial",
        checksum: "a".repeat(64),
        fromVersion: 0,
        toVersion: 1,
      };
      const state: FeatureStateDeclaration = {
        scope: "environment",
        namespace: "example.pending-context",
        schemaVersion: 1,
        minimumReaderVersion: 1,
        migrations: [migration],
      };
      const selected: FeaturePluginRelease = { ...release, format: 2, state };
      let activated = 0;
      const fiber = yield* Effect.forkChild(
        build(
          fixture({
            stateStore,
            selected: { format: 1, plugins: [{ enabled: true, release: selected }] },
            load: () =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  state: {
                    declaration: state,
                    schema: Schema.Struct({ preference: Schema.String }),
                    migrations: [
                      {
                        ...migration,
                        migrate: () =>
                          Deferred.succeed(entered, undefined).pipe(
                            Effect.andThen(Deferred.await(resume)),
                            Effect.as({ preference: "saved before activation" }),
                          ),
                      },
                    ],
                  } satisfies FeatureStateImplementation,
                  activate: Effect.sync(() => {
                    activated++;
                    return [readContext];
                  }),
                },
              }),
          }),
        ).pipe(Scope.provide(host)),
      );
      yield* Deferred.await(entered);
      yield* Scope.close(host, Exit.void);
      yield* Deferred.succeed(resume, undefined);
      const runtime = yield* Fiber.join(fiber);
      expect((yield* stateStore.inspect(state.namespace))?.value).toEqual({
        preference: "saved before activation",
      });
      expect(activated).toBe(0);
      expect(runtime.catalog[0]?.available).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("bounds cleanup after a failed activation and still admits the next plugin", () =>
    Effect.gen(function* () {
      const hangingRelease = { ...release, pluginId: "example/hanging-cleanup" };
      const cleanupStarted = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        build(
          fixture({
            selected: {
              format: 1,
              plugins: [
                { enabled: true, release: hangingRelease },
                { enabled: true, release },
              ],
            },
            load: (selected) =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  activate:
                    selected.pluginId === hangingRelease.pluginId
                      ? Effect.addFinalizer(() =>
                          Deferred.succeed(cleanupStarted, undefined).pipe(
                            Effect.andThen(Effect.never),
                          ),
                        ).pipe(Effect.andThen(Effect.die(new Error("Activation failed"))))
                      : Effect.succeed([readContext]),
                },
              }),
          }),
        ),
      );
      yield* Deferred.await(cleanupStarted);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = yield* Fiber.join(fiber);
      expect(runtime.catalog.map(({ pluginId, available }) => ({ pluginId, available }))).toEqual([
        { pluginId: hangingRelease.pluginId, available: false },
        { pluginId: release.pluginId, available: true },
      ]);
      expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
        title: "Canonical thread",
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each(["deadline", "host-close"] as const)(
    "a load that resolves after %s cannot activate or publish",
    (kind) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const pending = Promise.withResolvers<unknown>();
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        let activated = 0;
        const fiber = yield* Effect.forkChild(
          build(
            fixture({
              load: () => {
                Deferred.doneUnsafe(started, Effect.void);
                return pending.promise;
              },
            }),
          ).pipe(Scope.provide(host)),
        );
        yield* Deferred.await(started);
        if (kind === "deadline") {
          yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
          yield* Fiber.join(fiber);
          yield* TestClock.adjust(FEATURE_PLUGIN_START_LIMIT_MS);
        } else {
          yield* Scope.close(host, Exit.void);
        }
        pending.resolve({
          featurePlugin: {
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            target: "node",
            activate: Effect.sync(() => {
              activated++;
              return [readContext];
            }),
          },
        });
        yield* Effect.promise(() => pending.promise);
        const runtime = yield* Fiber.join(fiber);
        expect(activated).toBe(0);
        expect(runtime.catalog[0]?.available).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["deadline", "host-close", "rpc-cancel"] as const)(
    "finalizes admitted work on %s",
    (kind) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        let finalized = 0;
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        const handler: FeatureOperationHandler = {
          ...readContext,
          handle: () =>
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                finalized++;
              }).pipe(Effect.andThen(Deferred.succeed(stopped, undefined))),
            ).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Effect.never),
            ),
        };
        const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) })).pipe(
          Scope.provide(host),
        );
        const input = request(runtime, { deadlineMs: 50 });
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
              typeof WS_METHODS.pluginsInvoke
            > => tag !== WS_METHODS.pluginsInvoke,
          ),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              group.toLayer({
                [WS_METHODS.pluginsInvoke]: (input) => runtime.invoke(input, principal),
              }),
              RpcAuthorization.layer(principal.scopes),
            ),
          ),
        );
        const fiber = yield* Effect.forkChild(client[WS_METHODS.pluginsInvoke](input));
        yield* Deferred.await(started);
        if (kind === "deadline") {
          yield* TestClock.adjust(50);
          expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toMatchObject({
            code: "deadline",
            retryable: true,
          });
        } else if (kind === "host-close") {
          yield* Scope.close(host, Exit.void);
          yield* Fiber.interrupt(fiber);
          expect(yield* runtime.invoke(input, principal).pipe(Effect.flip)).toMatchObject({
            code: "unavailable",
          });
        } else {
          yield* Fiber.interrupt(fiber);
        }
        yield* Deferred.await(stopped);
        expect(finalized).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["host-close", "caller-interrupt", "plugin-interrupt"] as const)(
    "an in-flight call on %s is unavailable or interrupted, never a late success",
    (kind) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        const handler = implementFeatureOperation(definition, (input) =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(
              kind === "plugin-interrupt" ? Effect.interrupt : Deferred.await(release),
            ),
            Effect.as({
              title: "Canonical thread",
              project: "Canonical project",
              echo: input.echo,
              sessionId: principal.sessionId,
            }),
          ),
        );
        const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) })).pipe(
          Scope.provide(host),
        );
        const fiber = yield* Effect.forkChild(runtime.invoke(request(runtime), principal));
        yield* Deferred.await(started);
        if (kind !== "caller-interrupt") {
          if (kind === "host-close") yield* Scope.close(host, Exit.void);
          yield* Deferred.succeed(release, undefined);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(false);
          expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toMatchObject({ code: "unavailable" });
        } else {
          yield* Fiber.interrupt(fiber);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
          yield* Deferred.succeed(release, undefined);
          const settled = yield* runtime.invoke(request(runtime), principal);
          expect(settled.value).toMatchObject({ title: "Canonical thread" });
        }
      }).pipe(Effect.scoped),
  );
});

#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type PluginOperationInput,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { FeatureServiceInvocation, FeatureServices } from "@t3tools/plugin-api/feature-services";
import {
  readServiceLabel,
  serviceConsumerIdentity,
  serviceConsumerRelease,
  serviceProviderIdentity,
  serviceProviderRelease,
} from "@t3tools/plugin-thread-context/service-metadata";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import {
  acquireServiceConsumerArtifacts,
  acquireServiceProviderArtifacts,
} from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";

class ServiceProofError extends Schema.TaggedError<
  ServiceProofError,
  { readonly brand: unique symbol }
>()("ServiceProofError", {
  stage: Schema.String,
  cause: Schema.Defect(),
}) {}
const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new ServiceProofError({ stage, cause }) });
const environmentId = EnvironmentId.make("service-proof-environment");
const projectId = ProjectId.make("service-proof-project");
const threadId = ThreadId.make("service-proof-thread");
const scope = { environmentId, projectId, threadId };
const principal = { sessionId: "service-proof-reader", scopes: [AuthOrchestrationReadScope] };
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");

const seed = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId,
    title: "Canonical service thread",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  // Only this checker's temporary SQLite database is seeded, using real projection codecs.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* projects.apply({
        sequence: 0,
        eventId: EventId.make("service-proof-project-created"),
        aggregateKind: "project",
        aggregateId: projectId,
        commandId: CommandId.make("service-proof-project-create"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        occurredAt: DateTime.formatIso(now),
        type: "project.created",
        payload: {
          projectId,
          title: "Canonical service project",
          workspaceRoot: "/service-proof",
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(now),
          updatedAt: DateTime.formatIso(now),
        },
      });
      yield* threads.apply({
        id: EventId.make("service-proof-thread-created"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
    }),
  );
});

const request = (generation: string): PluginOperationInput => ({
  ...serviceConsumerIdentity,
  generation,
  operationId: readServiceLabel.localId,
  operationVersion: readServiceLabel.version,
  requestId: "service-proof-request",
  scope,
  input: { text: "scoped text" },
});
type ProviderRemote = typeof import("@t3tools/plugin-thread-context/service-provider-server");
type ConsumerRemote = typeof import("@t3tools/plugin-thread-context/service-consumer-server");

const checkServices = Effect.fn("ServiceProof.check")(function* (order: "forward" | "reverse") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-proof-" });
  const providerArtifact = yield* acquireServiceProviderArtifacts(0);
  const consumerArtifact = yield* acquireServiceConsumerArtifacts(0);
  const provider = serviceProviderRelease(providerArtifact.entry);
  const consumer = serviceConsumerRelease(consumerArtifact.entry);
  const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
  const stores = Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    FeatureStateStore.layer,
    DomainStore.layer,
  ).pipe(Layer.provideMerge(database));
  const infrastructure = yield* Layer.build(
    Layer.mergeAll(
      stores,
      DomainRegistry.layer,
      TaskRegistry.layer,
      SecureRandom.layerWebCrypto,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );
  yield* seed.pipe(Effect.provide(infrastructure));
  const projects = Context.get(infrastructure, ProjectStore.ProjectStoreV2);
  const threads = Context.get(infrastructure, ProjectionStore.ProjectionStoreV2);
  let providerRemote: ProviderRemote | undefined;
  let consumerRemote: ConsumerRemote | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (release) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        artifact: release.artifacts.node,
      },
      featureNodeShares,
    );
    if (release.pluginId === provider.pluginId) providerRemote = loaded as ProviderRemote;
    else if (release.pluginId === consumer.pluginId) consumerRemote = loaded as ConsumerRemote;
    return loaded;
  };
  const build = (releases: ReadonlyArray<FeaturePluginRelease>, host: Scope.Closeable) =>
    Layer.build(
      FeatureRuntime.layerFromSelectionWithDomains(
        { format: 1, plugins: releases.map((release) => ({ enabled: true, release })) },
        loader,
      ),
    ).pipe(
      Effect.provide(infrastructure),
      Scope.provide(host),
      Effect.map((context) => Context.get(context, FeatureRuntime.FeatureRuntime)),
    );
  const makeHost = Scope.make().pipe(
    Effect.tap((host) => Effect.addFinalizer(() => Scope.close(host, Exit.void))),
  );

  const baselineHost = yield* makeHost;
  const baseline = yield* build([], baselineHost);
  yield* assert("baseline", () => NodeAssert.deepStrictEqual(baseline.catalog, []));
  yield* Scope.close(baselineHost, Exit.void);

  const host = yield* makeHost;
  const runtime = yield* build(
    order === "forward" ? [provider, consumer] : [consumer, provider],
    host,
  );
  const active = runtime.catalog.find((entry) => entry.pluginId === consumer.pluginId);
  yield* assert("activation", () => {
    NodeAssert.equal(
      runtime.catalog.every((entry) => entry.available),
      true,
    );
    NodeAssert.ok(active?.generation);
    NodeAssert.ok(providerRemote);
    NodeAssert.ok(consumerRemote);
    for (const remote of [providerRemote!, consumerRemote!]) {
      NodeAssert.equal(remote.runtimeIdentity.FeatureServices, FeatureServices);
      NodeAssert.equal(remote.runtimeIdentity.FeatureServiceInvocation, FeatureServiceInvocation);
      NodeAssert.equal(remote.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(remote.runtimeIdentity.contextService, Context.Service);
    }
    NodeAssert.equal(consumerRemote!.runtimeIdentity.earlyRefusal(), "unavailable");
    NodeAssert.ok(
      providerRemote!.runtimeIdentity.events()[0]!.at <
        consumerRemote!.runtimeIdentity.events()[0]!.at,
    );
  });
  const input = request(active!.generation!);
  const result = yield* runtime.invoke(input, principal);
  yield* assert("scoped invocation", () =>
    NodeAssert.deepStrictEqual(result.value, {
      service: {
        label: "Service: scoped text",
        scope: { type: "project", environmentId, projectId },
        providerPluginId: serviceProviderIdentity.pluginId,
        consumerPluginId: serviceConsumerIdentity.pluginId,
        sessionId: principal.sessionId,
      },
      threadTitle: "Canonical service thread",
      optional: "absent",
    }),
  );
  const forbidden = yield* runtime.invoke(input, { ...principal, scopes: [] }).pipe(Effect.flip);
  const foreign = yield* runtime
    .invoke(
      { ...input, scope: { ...scope, environmentId: EnvironmentId.make("foreign") } },
      principal,
    )
    .pipe(Effect.flip);
  const wrongProject = yield* runtime
    .invoke({ ...input, scope: { ...scope, projectId: ProjectId.make("missing") } }, principal)
    .pipe(Effect.flip);
  yield* assert("authorization", () => {
    NodeAssert.equal(forbidden.code, "forbidden");
    NodeAssert.equal(foreign.code, "invalid-scope");
    NodeAssert.equal(wrongProject.code, "invalid-scope");
    NodeAssert.equal(
      providerRemote!.runtimeIdentity.events().filter((event) => event.phase === "call").length,
      1,
    );
  });
  yield* Scope.close(host, Exit.void);
  const closed = yield* runtime.invoke(input, principal).pipe(Effect.flip);
  yield* assert("reverse teardown", () => {
    NodeAssert.equal(closed.code, "unavailable");
    const consumerEvents = consumerRemote!.runtimeIdentity.events();
    const providerEvents = providerRemote!.runtimeIdentity.events();
    NodeAssert.deepStrictEqual(
      consumerEvents.map((event) => event.phase),
      ["activate", "dispose"],
    );
    NodeAssert.deepStrictEqual(
      providerEvents.map((event) => event.phase),
      ["acquire", "call", "dispose"],
    );
    NodeAssert.ok(consumerEvents.at(-1)!.at < providerEvents.at(-1)!.at);
  });

  for (const phase of ["missing", "version-mismatch"] as const) {
    const phaseHost = yield* makeHost;
    const incompatible: FeaturePluginRelease = {
      ...consumer,
      requiredServices: [
        {
          ...consumer.requiredServices![0],
          token: { ...consumer.requiredServices![0].token, version: "2" },
        },
      ],
    };
    const unavailable = yield* build(
      phase === "missing" ? [consumer] : [provider, incompatible],
      phaseHost,
    );
    const refusal = yield* unavailable.invoke(input, principal).pipe(Effect.flip);
    const project = yield* projects.get(projectId);
    const thread = yield* threads.findThread(threadId);
    yield* assert(phase, () => {
      NodeAssert.equal(
        unavailable.catalog.find((entry) => entry.pluginId === consumer.pluginId)?.available,
        false,
      );
      NodeAssert.equal(refusal.code, "unavailable");
      NodeAssert.equal(
        consumerRemote!.runtimeIdentity.events().filter((event) => event.phase === "activate")
          .length,
        1,
      );
      NodeAssert.equal(Option.isSome(project), true);
      NodeAssert.equal(thread?.title, "Canonical service thread");
    });
    yield* Scope.close(phaseHost, Exit.void);
  }
  yield* Console.log(
    "Independent service provider and consumer artifacts (" +
      order +
      "): shared SDK identity, planned startup, activation dispatch refusal, explicit optional absence, authorized project-scoped calls, missing/version-incompatible dependency isolation, canonical store availability, and reverse teardown passed. Node execution only.",
  );
});

const command = Command.make(
  "check-feature-services-runtime",
  { order: Flag.Literals("order", ["forward", "reverse"]) },
  ({ order }) => checkServices(order),
);
if (import.meta.main)
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );

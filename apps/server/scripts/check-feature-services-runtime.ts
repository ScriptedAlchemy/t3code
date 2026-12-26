#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { PluginOperationInput } from "@t3tools/contracts/plugins";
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

import { makeThread, threadCreatedEvent } from "../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import { planProjectCommand } from "../src/orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { serveInstalledNode } from "../src/plugins/installedNodeArtifacts.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";

class ServiceProofError extends Schema.TaggedError<
  ServiceProofError,
  { readonly brand: unique symbol }
>()("ServiceProofError", {
  stage: Schema.String,
  cause: Schema.Defect(),
}) {}
const assert = <A>(stage: string, check: () => A) =>
  Effect.try({ try: check, catch: (cause) => new ServiceProofError({ stage, cause }) });
const environmentId = EnvironmentId.make("service-proof-environment");
const projectId = ProjectId.make("service-proof-project");
const threadId = ThreadId.make("service-proof-thread");
const scope = { environmentId, projectId, threadId };
const principal = { sessionId: "service-proof-reader", scopes: [AuthOrchestrationReadScope] };

const seed = Effect.fn("ServiceProof.seed")(function* (workspaceRoot: string) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make("service-proof-project-create");
  const event = yield* Effect.fromResult(
    planProjectCommand({
      command: {
        type: "project.create",
        commandId,
        projectId,
        title: "Canonical service project",
        workspaceRoot,
      },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("service-proof-project-created"),
      now,
    }),
  );
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event,
  });
  yield* sink.write({
    events: [
      threadCreatedEvent(
        "service-proof-thread-created",
        makeThread(threadId, now, { projectId, title: "Canonical service thread" }),
      ),
    ],
  });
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

type ServiceRemote =
  | typeof import("@t3tools/plugin-thread-context/service-consumer-server")
  | typeof import("@t3tools/plugin-thread-context/service-provider-server");

const serveServices = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(
    new URL("../../../examples/plugin-thread-context/dist/node-services/", import.meta.url),
  );
  const nodeFiles = new Map<string, Uint8Array>();
  for (const file of yield* fs.readDirectory(root, { recursive: true })) {
    const entry = path.join(root, file);
    if ((yield* fs.stat(entry)).type === "File")
      nodeFiles.set("/" + file.split(path.sep).join("/"), yield* fs.readFile(entry));
  }
  const provider = serviceProviderRelease("/provider/mf-manifest.json");
  const consumer = serviceConsumerRelease("/consumer/mf-manifest.json");
  const selection = yield* serveInstalledNode({
    nodeFiles,
    selection: {
      format: 1,
      plugins: [provider, consumer].map((release) => ({ enabled: true, release })),
    },
  });
  return { provider: selection.plugins[0]!.release, consumer: selection.plugins[1]!.release };
});

const checkServices = Effect.fn("ServiceProof.check")(function* (order: "forward" | "reverse") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-proof-" });
  const { provider, consumer } = yield* serveServices;
  const stores = Layer.mergeAll(
    ProjectStore.layer,
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    FeatureStateStore.layer,
  ).pipe(
    Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"))),
  );
  const infrastructure = yield* Layer.build(
    Layer.mergeAll(
      EventSink.layer.pipe(Layer.provideMerge(stores)),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );
  yield* seed(directory).pipe(Effect.provide(infrastructure));
  const projects = Context.get(infrastructure, ProjectStore.ProjectStoreV2);
  const threads = Context.get(infrastructure, ProjectionStore.ProjectionStoreV2);
  const events: string[] = [];
  const loaded: Array<{ pluginId: string; identity: ServiceRemote["runtimeIdentity"] }> = [];
  const loader: FeatureRuntime.FeatureRemoteLoader = async (release) => {
    const remote = await loadNodePluginArtifact(
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        artifact: release.artifacts.node,
      },
      featureNodeShares,
    );
    const { runtimeIdentity: identity } = remote as ServiceRemote;
    identity.events = events;
    loaded.push({ pluginId: release.pluginId, identity });
    return remote;
  };
  const build = Effect.fn("ServiceProof.build")(function* (
    releases: ReadonlyArray<FeaturePluginRelease>,
  ) {
    const host = yield* Scope.fork(yield* Effect.scope, "sequential");
    const selection = {
      format: 1,
      plugins: releases.map((release) => ({ enabled: true, release })),
    };
    const context = yield* Layer.buildWithScope(
      FeatureRuntime.layerFromSelection(selection, loader),
      host,
    ).pipe(Effect.provide(infrastructure));
    return {
      runtime: Context.get(context, FeatureRuntime.FeatureRuntime),
      close: Scope.close(host, Exit.void),
    };
  });

  const baseline = yield* build([]);
  yield* assert("baseline", () => NodeAssert.deepStrictEqual(baseline.runtime.catalog, []));
  yield* baseline.close;
  const releases = order === "forward" ? [provider, consumer] : [consumer, provider];
  const { runtime, close } = yield* build(releases);
  const input = yield* assert("activation", () => {
    NodeAssert.deepStrictEqual(
      loaded.map(({ pluginId }) => pluginId),
      releases.map(({ pluginId }) => pluginId),
    );
    NodeAssert.notEqual(loaded[0]!.identity, loaded[1]!.identity);
    for (const { identity } of loaded) {
      NodeAssert.equal(identity.FeatureServices, FeatureServices);
      NodeAssert.equal(identity.FeatureServiceInvocation, FeatureServiceInvocation);
      NodeAssert.equal(identity.effectGen, Effect.gen);
      NodeAssert.equal(identity.contextService, Context.Service);
    }
    NodeAssert.deepStrictEqual(events, [
      "provider:acquire",
      "consumer:activate",
      "activation:unavailable",
    ]);
    NodeAssert.deepStrictEqual(
      runtime.catalog.map(({ available }) => available),
      [true, true],
    );
    const active = runtime.catalog.find((entry) => entry.pluginId === consumer.pluginId);
    NodeAssert.ok(active?.generation);
    return request(active.generation);
  });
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
      projectTitle: "Canonical service project",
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
  });
  yield* close;
  const closed = yield* runtime.invoke(input, principal).pipe(Effect.flip);
  yield* assert("reverse teardown", () => {
    NodeAssert.equal(closed.code, "unavailable");
    NodeAssert.deepStrictEqual(events, [
      "provider:acquire",
      "consumer:activate",
      "activation:unavailable",
      "provider:call",
      "consumer:dispose",
      "provider:dispose",
    ]);
  });

  for (const phase of ["missing", "version-mismatch"] as const) {
    events.length = 0;
    loaded.length = 0;
    const negative = yield* build(
      phase === "missing"
        ? [consumer]
        : [provider, serviceConsumerRelease(consumer.artifacts.node.entry, "2")],
    );
    const refusal = yield* negative.runtime.invoke(input, principal).pipe(Effect.flip);
    const project = yield* projects.get(projectId);
    const thread = yield* threads.findThread(threadId);
    yield* negative.close;
    yield* assert(phase, () => {
      NodeAssert.ok(loaded.some(({ pluginId }) => pluginId === consumer.pluginId));
      NodeAssert.equal(
        negative.runtime.catalog.find((entry) => entry.pluginId === consumer.pluginId)?.available,
        false,
      );
      NodeAssert.equal(refusal.code, "unavailable");
      NodeAssert.deepStrictEqual(
        events,
        phase === "missing" ? [] : ["provider:acquire", "provider:dispose"],
      );
      NodeAssert.equal(Option.getOrThrow(project).title, "Canonical service project");
      NodeAssert.equal(thread?.title, "Canonical service thread");
    });
  }
  yield* Console.log(
    `Emitted Node services (${order}) passed SDK identity, activation refusal, scoped calls, authorization, SQLite, missing and incompatible dependencies, and reverse teardown.`,
  );
});

const command = Command.make(
  "check-feature-services-runtime",
  { order: Flag.Literals("order", ["forward", "reverse"]) },
  ({ order }) => checkServices(order),
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(SecureRandom.layerWebCrypto, NodeServices.layer)),
    NodeRuntime.runMain,
  );
}

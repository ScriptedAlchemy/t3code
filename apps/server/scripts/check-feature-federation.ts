#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureInvocation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
} from "@t3tools/plugin-api/feature-server";
import {
  FeaturePluginSelection,
  projectServerFeatures,
  validateFeatureReleaseCompatibility,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import { readFeatureInstallation } from "@t3tools/plugin-api/installation";
import { FeatureState, type FeatureStateJson } from "@t3tools/plugin-api/feature-state";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import { FeatureServices } from "@t3tools/plugin-api/feature-services";
import { unavailableProjectStorage } from "../src/plugins/FeatureProjectStorageStore.ts";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import {
  threadContextRelease,
  threadContextStateV1Release,
} from "@t3tools/plugin-thread-context/release";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../src/config.ts";
import { tlaRelease } from "../testkit/FeatureTools.ts";
import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import { serveFixtureArtifacts } from "../../../examples/provider-fixture/scripts/artifacts.ts";
import { packFeaturePlugin } from "../../../scripts/pack-feature-plugin.ts";
import {
  makeMessage,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as FeatureEvidenceHost from "../src/plugins/FeatureEvidenceHost.ts";
import * as FeaturePluginInstaller from "../src/plugins/FeaturePluginInstaller.ts";
import * as FeatureWorkerResources from "../src/plugins/FeatureWorkerResources.ts";
import { serveInstalledNode } from "../src/plugins/installedNodeArtifacts.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { loadProviderPlugins } from "../src/plugins/providerPlugins.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";

class FeatureFederationCheckError extends Schema.TaggedError<FeatureFederationCheckError>()(
  "FeatureFederationCheckError",
  {
    stage: Schema.Literals([
      "artifacts",
      "identity",
      "provider",
      "activation",
      "invocation",
      "cleanup",
      "state",
      "adoption",
      "evidence",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Feature federation proof failed during ${this.stage}.`;
  }
}

const assert = (stage: FeatureFederationCheckError["stage"], check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new FeatureFederationCheckError({ stage, cause }) });

const loadArtifact = Effect.fn("FeatureFederationCheck.loadArtifact")(function* (
  release: FeaturePluginRelease,
) {
  yield* assert("identity", () =>
    validateFeatureReleaseCompatibility(release, featureHostCompatibility),
  );
  const loaded = yield* Effect.tryPromise({
    try: () =>
      loadNodePluginArtifact(
        {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          artifact: release.artifacts.node,
        },
        featureNodeShares,
      ),
    catch: (cause) => new FeatureFederationCheckError({ stage: "artifacts", cause }),
  });
  const plugin = yield* Effect.try({
    try: () => validateServerFeaturePluginIdentity(loaded, release),
    catch: (cause) => new FeatureFederationCheckError({ stage: "identity", cause }),
  });
  return { plugin, loaded };
});

const loadFeature = Effect.fn("FeatureFederationCheck.load")(function* (
  release: FeaturePluginRelease,
) {
  const { plugin, loaded } = yield* loadArtifact(release);
  const { runtimeIdentity } = loaded as typeof import("@t3tools/plugin-thread-context/server");
  yield* assert("identity", () => {
    NodeAssert.equal(runtimeIdentity.FeatureInvocation, FeatureInvocation);
    NodeAssert.equal(runtimeIdentity.FeatureState, FeatureState);
    NodeAssert.equal(runtimeIdentity.effectGen, Effect.gen);
    NodeAssert.equal(runtimeIdentity.contextService, Context.Service);
  });
  return { plugin, runtimeIdentity };
});

const Labels = Schema.Struct({
  projectLabel: Schema.String,
  threadLabel: Schema.optionalKey(Schema.String),
});
const decodeLabels = Schema.decodeUnknownEffect(Labels);

const verifyRelease = Effect.fn("FeatureFederationCheck.verifyRelease")(function* (
  release: FeaturePluginRelease,
  expected: { readonly schemaVersion: number; readonly value: FeatureStateJson },
) {
  const store = yield* FeatureStateStore.FeatureStateStore;
  const { plugin, runtimeIdentity } = yield* loadFeature(release);
  if (plugin.state === undefined) {
    return yield* new FeatureFederationCheckError({
      stage: "state",
      cause: "Missing fixture state.",
    });
  }
  const snapshot = yield* store.prepare(release, plugin.state);
  yield* assert("state", () => {
    NodeAssert.equal(snapshot.schemaVersion, expected.schemaVersion);
    NodeAssert.deepStrictEqual(snapshot.value, expected.value);
  });
  const labels = yield* decodeLabels(snapshot.value);
  const scope = {
    environmentId: EnvironmentId.make("feature-proof-environment"),
    projectId: ProjectId.make("feature-proof-project"),
    threadId: ThreadId.make("feature-proof-thread"),
  };
  const context = { ...scope, projectTitle: "Federated project", threadTitle: "Federated thread" };
  const before = runtimeIdentity.activationCounts();
  yield* Effect.gen(function* () {
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The external ABI erases plugin errors; this boundary maps them to a typed proof failure.
    const active = yield* plugin.activate.pipe(
      Effect.provideService(FeatureState, { snapshot }),
      Effect.provideService(FeatureProjectStorage, unavailableProjectStorage.reader),
      Effect.provideService(FeatureServices, {
        resolve: () => Effect.die("The thread-context fixture declares no service dependencies."),
      }),
      Effect.mapError((cause) => new FeatureFederationCheckError({ stage: "activation", cause })),
    );
    const handlers = yield* Effect.try({
      try: () => validateFeatureOperationHandlers(active, release),
      catch: (cause) => new FeatureFederationCheckError({ stage: "activation", cause }),
    });
    yield* assert("activation", () =>
      NodeAssert.deepStrictEqual(runtimeIdentity.activationCounts(), {
        activations: before.activations + 1,
        finalizations: before.finalizations,
      }),
    );
    const handler = handlers[0]!;
    yield* assert("invocation", () => NodeAssert.equal(handler.definition.scope, "thread"));
    const handle = handler.handle as (
      input: unknown,
    ) => Effect.Effect<unknown, unknown, FeatureInvocation | Scope.Scope>;
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The external ABI erases plugin errors; this boundary maps them to a typed proof failure.
    const result = yield* handle({}).pipe(
      Effect.provideService(FeatureInvocation, {
        scope,
        principal: { sessionId: "feature-proof-session" },
        readThreadContext: Effect.succeed(context),
        readDomainSnapshot: () => Effect.die("The thread-context fixture declares no domains."),
      }),
      Effect.mapError((cause) => new FeatureFederationCheckError({ stage: "invocation", cause })),
    );
    const expectedLabels =
      release.state?.schemaVersion === 1 ? { projectLabel: labels.projectLabel } : labels;
    yield* assert("invocation", () =>
      NodeAssert.deepStrictEqual(result, { ...context, ...expectedLabels }),
    );
  }).pipe(Effect.scoped);
  yield* assert("cleanup", () =>
    NodeAssert.deepStrictEqual(runtimeIdentity.activationCounts(), {
      activations: before.activations + 1,
      finalizations: before.finalizations + 1,
    }),
  );
  const retained = yield* store.inspect(snapshot.namespace);
  yield* assert("state", () => NodeAssert.deepStrictEqual(retained, snapshot));
  return snapshot;
});

const stateLayer = (filename: string) =>
  FeatureStateStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(filename)));

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(FeaturePluginSelection));

const installedFeature = Effect.fn("FeatureFederationCheck.installedFeature")(function* (
  directory: string,
) {
  const installed = yield* readFeatureInstallation(directory);
  const server = installed && projectServerFeatures(installed.selection);
  if (!installed || !server?.plugins[0]?.enabled) {
    return yield* new FeatureFederationCheckError({
      stage: "artifacts",
      cause: "Missing installed feature.",
    });
  }
  const selection = yield* serveInstalledNode({
    selection: server,
    nodeFiles: installed.nodeFiles,
  });
  return { installed, release: selection.plugins[0]!.release };
});

const verifyInstalled = Effect.fn("FeatureFederationCheck.verifyInstalled")(function* (
  directory: string,
  releaseId: string,
  schemaVersion: number,
) {
  const { installed, release } = yield* installedFeature(directory);
  yield* assert("identity", () => {
    NodeAssert.equal(release.releaseId, releaseId);
    const web = release.artifacts.web;
    NodeAssert.ok(web && installed.webFiles.has(web.entry));
  });
  const path = yield* Path.Path;
  yield* verifyRelease(release, {
    schemaVersion,
    value:
      schemaVersion === 1
        ? { projectLabel: "Project" }
        : { projectLabel: "Project", threadLabel: "Thread" },
  }).pipe(Effect.provide(stateLayer(path.join(directory, "statev2.sqlite"))));
});

const verifyProjectEvidence = Effect.fn("FeatureFederationCheck.verifyProjectEvidence")(function* (
  release: FeaturePluginRelease,
) {
  const { loaded } = yield* loadArtifact(release);
  const { readProjectEvidence } = loaded as typeof import("@t3tools/plugin-thread-context/server");
  const environmentId = EnvironmentId.make("feature-proof-environment");
  const projectId = ProjectId.make("feature-proof-project");
  const threadId = ThreadId.make("feature-proof-thread");
  const now = DateTime.makeUnsafe("2026-11-01T00:00:00Z");
  const workspaceRoot = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();

  const stores = Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    OrchestrationEventStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  const evidence = FeatureEvidenceHost.layer.pipe(
    Layer.provideMerge(stores),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );

  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
    const timestamp = DateTime.formatIso(now);
    const project = yield* events.appendProjectEvent({
      eventId: EventId.make("feature-proof-project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: timestamp,
      type: "project.created",
      payload: {
        projectId,
        title: "Federated project",
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    });
    yield* projects.apply(project);
    const commit = Effect.fn("FeatureFederationCheck.commitEvidence")(function* (
      changes: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) {
      const stored = yield* sql.withTransaction(
        Effect.gen(function* () {
          const stored = yield* events.appendAgentEvents({ events: changes });
          for (const change of changes) yield* projections.apply(change);
          return stored;
        }),
      );
      yield* events.publishCommitted(stored);
    });

    const thread = threadCreatedEvent(
      "feature-proof-thread-created",
      makeThread(threadId, now, { projectId }),
    );
    const original = "Message from an inactive thread. ".repeat(12).trimEnd();
    const message = makeMessage(threadId, MessageId.make("feature-proof-message"), now, {
      text: original,
    });
    const initial = messageUpdatedEvent("feature-proof-message-created", message);
    yield* commit([thread, initial]);

    const waiting = yield* Deferred.make<void>();
    const worker = host.bindProject({
      projectId,
      workerId: "feature-proof",
      version: "1",
      isCurrent: Effect.succeed(true),
      // The host starts the closure race when the remote enters the change wait.
      awaitClosed: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
    });
    const run = (cursor?: string) =>
      readProjectEvidence(threadId, cursor).pipe(
        Effect.provideService(FeatureProjectEvidence, worker),
      );
    const first = yield* run();
    yield* assert("evidence", () => {
      NodeAssert.equal(first.changes.completeness, "resync-required");
      NodeAssert.equal(first.text, original);
      NodeAssert.ok(first.chunks > 1);
    });

    const pending = yield* run(first.changes.cursor).pipe(Effect.forkChild);
    yield* Effect.raceFirst(
      Deferred.await(waiting),
      Fiber.join(pending).pipe(
        Effect.andThen(assert("evidence", () => NodeAssert.fail("The remote skipped the wait."))),
      ),
    );
    const updated = "Revised message from the same inactive thread.";
    const edit = messageUpdatedEvent("feature-proof-message-edited", { ...message, text: updated });
    yield* commit([edit]);
    const next = yield* Fiber.join(pending);
    yield* assert("evidence", () => {
      NodeAssert.equal(next.changes.completeness, "complete");
      NodeAssert.ok(next.changes.watermark > first.changes.watermark);
      NodeAssert.deepStrictEqual(
        next.changes.items.map(({ threadId, eventType, membership }) => ({
          threadId,
          eventType,
          membership,
        })),
        [{ threadId, eventType: "message.updated", membership: "present" }],
      );
      NodeAssert.equal(next.text, updated);
    });
  }).pipe(Effect.provide(evidence), Effect.timeout("15 seconds"));
  yield* Console.log("Verified emitted project evidence, chunked records, and cursor catch-up.");
});

const verifyTla = Effect.fn("FeatureFederationCheck.verifyTla")(
  function* (cli: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const code = yield* spawner.exitCode(
      ChildProcess.make(
        process.execPath,
        [
          cli,
          "plugins",
          "feature",
          "enable",
          "https://scriptedalchemy.github.io/t3-plugins/tla-ts/tla-ts-v3/6b940ccf735e/",
          "--manifest-sha256",
          "6b940ccf735e392189a5f9c408e27079e92844547d2519419c56d4cca4c89d8c",
          "--base-dir",
          root,
        ],
        { env: { HOME: root, T3CODE_HOME: root }, stdout: "inherit", stderr: "inherit" },
      ),
    );
    yield* assert("artifacts", () => NodeAssert.equal(code, 0));
    const { stateDir } = yield* ServerConfig.deriveServerPaths(root, undefined);
    const { installed, release } = yield* installedFeature(stateDir);
    const { plugin } = yield* loadArtifact(release);
    const worker = plugin.projectWorkers?.[0]?.declaration;
    const resources = installed.resourceRoots.get(release.pluginId);
    if (!worker || !resources) {
      return yield* new FeatureFederationCheckError({
        stage: "artifacts",
        cause: "Missing TLA-ts worker.",
      });
    }
    yield* assert("identity", () => {
      NodeAssert.equal(release.pluginId, "t3/tla-ts");
      NodeAssert.deepStrictEqual(release.tools, tlaRelease.tools);
      NodeAssert.equal(installed.webFiles.size, 0);
      NodeAssert.equal(plugin.contexts?.[0]?.declaration.localId, "tla-feedback");
    });
    const service = yield* FeatureWorkerResources.FeatureWorkerResources;
    const prepared = yield* service.prepare(release, worker, resources);
    const bound = prepared.bind(
      {
        project: {
          environmentId: EnvironmentId.make("feature-proof-environment"),
          projectId: ProjectId.make("feature-proof-project"),
          title: "TLA-ts",
          workspaceRoot: root,
          archived: false,
          repositories: [],
        },
        workerId: worker.localId,
        generation: "proof",
        cache: { directory: root, revision: "proof", retention: "derived" },
        worktrees: () => Effect.succeed({ complete: true, items: [] }),
      },
      () => true,
      yield* Effect.scope,
    );
    yield* fs.makeDirectory(path.join(root, "tla"));
    yield* fs.writeFileString(
      path.join(root, "tla", "toggle.tla.ts"),
      "let on = false; export function toggle() { on = !on; } export function off() { return !on; }",
    );
    const check = '{"id":1,"worktreePath":null,"input":{"action":"check"}}\n';
    // Each reply waits briefly for the check, which first loads the checker.
    const reply = yield* bound.openQuery("worker", Stream.forever(Stream.make(check))).pipe(
      Stream.dropWhile((frame) => JSON.stringify(frame).includes('"status":"pending"')),
      Stream.runHead,
      Effect.timeout("30 seconds"),
    );
    yield* assert("invocation", () =>
      NodeAssert.partialDeepStrictEqual(Option.getOrUndefined(reply), {
        id: 1,
        value: { models: [{ status: "violation", property: "off", steps: ["toggle"] }] },
      }),
    );
    yield* Console.log("Verified the installed Node-only TLA-ts feature and its counterexample.");
  },
  Effect.provide(FeatureWorkerResources.layer),
  Effect.scoped,
);

const checkFeatureFederation = Effect.gen(function* () {
  const paths = yield* Path.Path;
  yield* verifyTla(yield* paths.fromFileUrl(new URL("../src/bin.ts", import.meta.url)));
  const providerArtifact = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => serveFixtureArtifacts(),
      catch: (cause) => new FeatureFederationCheckError({ stage: "artifacts", cause }),
    }),
    (server) => Effect.promise(server.close),
  );
  const provider = fixtureRelease(providerArtifact.entry, "/federation/fixture/mf-manifest.json");
  const providers = yield* loadProviderPlugins({
    format: 1,
    plugins: [{ enabled: true, release: provider }],
  });
  yield* assert("provider", () => NodeAssert.equal(providers.providerPlugins[0]?.available, true));
  const artifact = yield* acquireThreadContextArtifacts(0);
  const v1 = threadContextStateV1Release(artifact.entry);
  const v2 = threadContextRelease(artifact.entry);
  yield* verifyProjectEvidence(v2);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-state-" });
  const filename = path.join(directory, "statev2.sqlite");
  const files = yield* path.fromFileUrl(
    new URL("../../../examples/plugin-thread-context/dist/federation", import.meta.url),
  );
  const packageRelease = Effect.fn("FeatureFederationCheck.packageRelease")(function* (
    release: FeaturePluginRelease,
  ) {
    const source = path.join(directory, release.releaseId);
    const selection = source + ".json";
    yield* fs.writeFileString(
      selection,
      yield* encodeSelection({ format: 1, plugins: [{ enabled: true, release }] }),
    );
    const pin = yield* packFeaturePlugin(selection, files, source);
    return { source, pin };
  });
  const first = yield* packageRelease(v1);
  const second = yield* packageRelease(v2);
  const installer = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
    Effect.provide(FeaturePluginInstaller.layer(directory)),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Node pins a container name to one artifact URL for the life of the process.
  for (const { select, release, version } of [
    { select: installer.install(first.source, first.pin), release: v1, version: 1 },
    { select: installer.install(second.source, second.pin), release: v2, version: 2 },
    { select: installer.rollback(), release: v1, version: 2 },
    { select: installer.rollback(), release: v2, version: 2 },
  ]) {
    yield* select;
    const code = yield* spawner.exitCode(
      ChildProcess.make(
        process.execPath,
        [import.meta.filename, "--installed", directory, release.releaseId, String(version)],
        { env: { HOME: directory, T3CODE_HOME: directory }, stdout: "inherit", stderr: "inherit" },
      ),
    );
    yield* assert("activation", () => NodeAssert.equal(code, 0));
    yield* Console.log(`Verified installed ${release.releaseId} with state schema ${version}`);
  }
  yield* installer.disable();
  const disabled = yield* readFeatureInstallation(directory);
  yield* assert("artifacts", () => {
    NodeAssert.equal(disabled?.selection.plugins[0]?.enabled, false);
    NodeAssert.equal(disabled?.nodeFiles.size, 0);
    NodeAssert.equal(disabled?.webFiles.size, 0);
  });

  yield* Effect.gen(function* () {
    const store = yield* FeatureStateStore.FeatureStateStore;
    const before = yield* store.inspect("thread-context");
    yield* store.reserve({ format: 1, plugins: [{ enabled: false, release: v2 }] });
    const missing = {
      ...v2,
      artifacts: {
        ...v2.artifacts,
        node: { ...v2.artifacts.node, entry: new URL("missing.json", artifact.entry).href },
      },
    };
    const unavailable = yield* Effect.exit(loadFeature(missing));
    yield* assert("artifacts", () => NodeAssert.equal(Exit.isFailure(unavailable), true));
    const after = yield* store.inspect("thread-context");
    yield* assert("state", () => NodeAssert.deepStrictEqual(after, before));
    yield* store.cleanup({ pluginId: v2.pluginId, namespace: "thread-context" });
    const removed = yield* store.inspect("thread-context");
    yield* assert("cleanup", () => NodeAssert.equal(removed, null));
  }).pipe(Effect.provide(Layer.fresh(stateLayer(filename))), Effect.scoped);
  yield* Console.log(
    "Independent feature state: disabled/missing retention and host cleanup without plugin code.",
  );

  const adoptedValue = {
    projectLabel: "Workspace",
    futureField: "retained",
    threadLabel: "Thread",
  };
  const adoptionFilename = path.join(directory, "adoption.sqlite");
  yield* Effect.gen(function* () {
    const store = yield* FeatureStateStore.FeatureStateStore;
    const { plugin } = yield* loadFeature(v2);
    if (plugin.state === undefined || v1.state === undefined) {
      return yield* new FeatureFederationCheckError({
        stage: "adoption",
        cause: "Missing fixture state.",
      });
    }
    const source = {
      sourceId: "legacy-thread-context-fixture",
      schemaVersion: 1,
      minimumReaderVersion: 1,
      value: { projectLabel: "Workspace", futureField: "retained" },
      migrations: v1.state.migrations,
    };
    const failed = yield* Effect.exit(
      store.adopt(v2, plugin.state, {
        ...source,
        value: { projectLabel: 42 },
      }),
    );
    yield* assert("adoption", () => NodeAssert.equal(Exit.isFailure(failed), true));
    const absent = yield* store.inspect("thread-context");
    yield* assert("adoption", () => NodeAssert.equal(absent, null));
    const adopted = yield* store.adopt(v2, plugin.state, source);
    const repeated = yield* store.adopt(v2, plugin.state, source);
    yield* assert("adoption", () => {
      NodeAssert.deepStrictEqual(adopted.value, adoptedValue);
      NodeAssert.deepStrictEqual(repeated, adopted);
    });
  }).pipe(Effect.provide(Layer.fresh(stateLayer(adoptionFilename))), Effect.scoped);
  yield* verifyRelease(v1, { schemaVersion: 2, value: adoptedValue }).pipe(
    Effect.provide(Layer.fresh(stateLayer(adoptionFilename))),
    Effect.scoped,
  );
  yield* Console.log(
    "Independent feature state: failed adoption rolled back; retry/duplicate adoption and older reader preserved unknown fields.",
  );
});

const command = Command.make(
  "check-feature-federation",
  {
    releaseCli: Flag.String("release-cli").pipe(
      Flag.withDescription("Only check the published companion against this release CLI."),
      Flag.optional,
    ),
  },
  ({ releaseCli }) =>
    Option.isSome(releaseCli) ? verifyTla(releaseCli.value) : checkFeatureFederation,
).pipe(
  Command.withDescription(
    "Verify emitted feature identity, project evidence, state migrations, and activation lifetime.",
  ),
);

if (import.meta.main) {
  const [mode, directory, releaseId, version] = process.argv.slice(2);
  Effect.gen(function* () {
    if (mode === "--installed" && directory && releaseId && (version === "1" || version === "2")) {
      return yield* verifyInstalled(directory, releaseId, Number(version));
    }
    return yield* Command.run(command, { version: "0.0.0" });
  }).pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}

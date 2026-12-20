#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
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
import { FEATURE_COMPANION_MANIFEST } from "@t3tools/plugin-api/feature-installation";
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
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import type * as Scope from "effect/Scope";
import * as Command from "effect/cli/Command";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import { serveFixtureArtifacts } from "../../../examples/provider-fixture/scripts/artifacts.ts";
import { packFeaturePlugin } from "../../../scripts/pack-feature-plugin.ts";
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

const verifyTla = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const dist = yield* path.fromFileUrl(
    new URL("../../../packages/plugin-tla-ts/dist", import.meta.url),
  );
  const manifest = yield* fs.readFile(path.join(dist, FEATURE_COMPANION_MANIFEST));
  const installer = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
    Effect.provide(FeaturePluginInstaller.layer(root)),
  );
  yield* installer.enable(dist, yield* digest.digestHex(Digest.sha256, manifest));
  const { installed, release } = yield* installedFeature(root);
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
  const [reply] = yield* bound
    .openQuery("worker", Stream.make('{"id":1,"worktreePath":null,"input":{"action":"check"}}\n'))
    .pipe(Stream.runCollect);
  yield* assert("invocation", () =>
    NodeAssert.partialDeepStrictEqual(reply, {
      id: 1,
      value: { models: [{ status: "violation", property: "off", steps: ["toggle"] }] },
    }),
  );
  yield* Console.log("Verified the installed Node-only TLA-ts feature and its counterexample.");
}).pipe(Effect.provide(FeatureWorkerResources.layer), Effect.scoped);

const checkFeatureFederation = Effect.gen(function* () {
  yield* verifyTla;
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

const command = Command.make("check-feature-federation", {}, () => checkFeatureFederation).pipe(
  Command.withDescription(
    "Verify emitted feature identity, owned state, migrations, and activation lifetime.",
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

// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fixture reads the bundled pack synchronously.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  type PluginOperationInput,
  type ServerFeaturePlugin,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { decodeFeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { pstackHash, pstackPackEntries } from "@t3tools/pstack";
import {
  PSTACK_PROVIDER_OPERATION,
  PstackProviderRequest,
  PstackProviderResponse,
} from "@t3tools/pstack/provider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { compileFeatureOperations, makeFeatureInvoker } from "../plugins/FeatureRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PstackPack from "./PstackPack.ts";
import { claudeProvider, dependencies } from "./PstackPack.testkit.ts";

const environmentId = EnvironmentId.make("environment:pstack-provider");
const projectId = ProjectId.make("project:pstack-provider");
const generation = "gen-pstack";

// A minimal provider for the contract; the distributable one lives in t3-plugins.
const readPack = defineFeatureOperation({
  ...PSTACK_PROVIDER_OPERATION,
  scope: "project",
  access: "read",
  input: PstackProviderRequest,
  output: PstackProviderResponse,
  error: Schema.Literal("out-of-range"),
});
const release = decodeFeaturePluginSelection({
  format: 1,
  plugins: [
    {
      enabled: true,
      release: {
        format: 29,
        ...featureHostCompatibility,
        pluginId: "t3/pstack",
        releaseId: "pstack-test",
        operations: [{ ...PSTACK_PROVIDER_OPERATION, scope: "project", access: "read" }],
        contributions: [],
        artifacts: {
          node: { entry: "https://example.test/mf-manifest.json", expose: "./feature" },
        },
      },
    },
  ],
}).plugins[0]!.release;
const entries = pstackPackEntries(
  new URL("../../../../packages/pstack", import.meta.url).pathname,
).map((entry) => ({ ...entry, bytes: new Uint8Array(NodeFS.readFileSync(entry.sourcePath)) }));
const content = { hash: pstackHash(entries) };
const packBytes = Buffer.concat(entries.map((entry) => entry.bytes));
const servePack = (hash: string, chunkBytes = 36 * 1024) =>
  implementFeatureOperation(readPack, ({ offset }) =>
    offset === null
      ? Effect.succeed({
          version: "test",
          hash,
          files: entries.map((entry) => ({
            path: entry.packPath,
            executable: entry.executable,
            size: entry.bytes.length,
          })),
        })
      : offset >= packBytes.length
        ? Effect.fail("out-of-range" as const)
        : Effect.succeed({
            data: packBytes.subarray(offset, offset + chunkBytes).toString("base64"),
          }),
  );

const layerRecords = Layer.merge(ProjectStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.tap((context) =>
    Context.get(context, ProjectStore.ProjectStoreV2).apply({
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-12-01T00:00:00.000Z",
      sequence: 1,
      eventId: EventId.make("event:pstack-provider"),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "pstack provider",
        workspaceRoot: "/workspace/pstack-provider",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    }),
  ),
);

/** The real plugin operation behind the host's dispatcher, as an installed release runs it. */
const makeProvider = Effect.fn("makeProvider")(function* (
  operation = servePack(content.hash),
  beforeRead = (_input: PluginOperationInput) => Effect.void,
) {
  const context = yield* Layer.build(layerRecords);
  const scope = yield* Scope.fork(yield* Effect.scope);
  const invoke = yield* makeFeatureInvoker(
    new Map([
      [
        release.pluginId,
        {
          releaseId: release.releaseId,
          generation,
          scope,
          queryWorker: undefined,
          operations: compileFeatureOperations([operation], release),
        },
      ],
    ]),
    () => false,
  ).pipe(Effect.provide(context));
  const calls: PluginOperationInput[] = [];
  const entry: ServerFeaturePlugin = {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: featureHostCompatibility.hostApiVersion,
    available: true,
    generation,
    operations: [...release.operations],
  };
  const catalog: ServerFeaturePlugin[] = [entry];
  const runtime: PstackPack.PstackFeatureBinding["runtime"] = {
    get catalog() {
      return catalog;
    },
    invoke: (input, principal) => {
      calls.push(input);
      return beforeRead(input).pipe(
        Effect.andThen(invoke(input, principal)),
        Effect.provide(context),
      );
    },
  };
  const bind = PstackPack.bindFeatureRuntime(runtime).pipe(Effect.provide(context));
  return { bind, calls, catalog, entry };
});

const makeLayers = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pstack-provider-" });
  const providers = dependencies(
    root,
    [claudeProvider],
    ServerSettings.layerTest({ pstackEnabled: true }),
  );

  const { stateDir } = yield* ServerConfig.deriveServerPaths(root, undefined);
  return {
    stateDir,
    missingBundle: PstackPack.layerFromSource(root).pipe(Layer.provide(providers)),
    provider: PstackPack.layerFromProvider(release.pluginId).pipe(Layer.provide(providers)),
    bundled: PstackPack.layerFromSource(
      new URL("../../../../packages/pstack", import.meta.url).pathname,
    ).pipe(Layer.provide(providers)),
  };
});

const architect = { text: "$pstack:architect design it", records: [], projectId };

it.layer(NodeServices.layer)("PstackPack with an installed provider", (it) => {
  it.effect("serves the provider's pack with T3's roles and reuses it after a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const layers = yield* makeLayers;
      const provider = yield* makeProvider();
      const packDir = path.join(layers.stateDir, "pstack", "pack-v4");
      const modelsPath = path.join(layers.stateDir, "pstack", "models.md");
      // The user's saved seats stay authoritative over the provider's defaults.
      yield* fs.makeDirectory(path.dirname(modelsPath), { recursive: true });
      yield* fs.writeFileString(modelsPath, "architect runners: claudeAgent/claude-fable-5-2\n");
      const first = yield* Effect.gen(function* () {
        yield* provider.bind;
        const pack = yield* PstackPack.PstackPack;
        const catalog = yield* pack.catalog;
        assert.isTrue(catalog?.some((skill) => skill.name === "pstack:architect"));
        assert.isTrue(catalog?.every((skill) => skill.path.startsWith(packDir)));
        return (yield* pack.expandComposer(architect, { createdBy: "user" })).text;
      }).pipe(Effect.provide(layers.provider));
      assert.include(first, `<pstack>: ${packDir}\n<models>: ${modelsPath}\n`);
      assert.match(
        first,
        /- architect runners: \[1\] {"providerInstanceId":"claudeAgent","model":"claude-fable-5-2"[^\n]*}\n/,
      );
      assert.match(first, /- feature, refactoring: \[1\] [^\n]*"claude-opus-5-5"/);
      // One index read, then chunks; every read is project-scoped and names no path.
      const calls = provider.calls.length;
      assert.isAbove(calls, 1);
      const offsets = provider.calls.map(
        (call) => (call.input as { offset: number | null }).offset,
      );
      assert.equal(offsets[0], null);
      assert.deepEqual(
        offsets.slice(1),
        offsets.slice(1).sort((a, b) => a! - b!),
      );
      for (const call of provider.calls)
        assert.deepEqual(call.scope, { type: "project", environmentId, projectId });
      assert.equal(yield* fs.readFileString(path.join(packDir, ".t3-pstack-hash")), content.hash);
      assert.equal(
        (yield* fs.stat(path.join(packDir, "skills/statechart/scripts/statechart"))).mode & 0o111,
        0o111,
      );

      // A restarted server finds the same release's pack on disk and makes no call.
      const restarted = yield* Effect.gen(function* () {
        yield* provider.bind;
        return yield* (yield* PstackPack.PstackPack).catalog;
      }).pipe(Effect.provide(layers.provider));
      assert.isTrue(restarted?.some((skill) => skill.name === "pstack:architect"));
      assert.equal(provider.calls.length, calls);

      const markerPath = path.join(packDir, ".t3-pstack-provider");
      assert.equal(
        yield* fs.readFileString(markerPath),
        `${release.pluginId} ${release.releaseId}`,
      );
      const missingBundle = yield* Effect.gen(function* () {
        return yield* (yield* PstackPack.PstackPack).catalog;
      }).pipe(Effect.provide(layers.missingBundle));
      assert.isUndefined(missingBundle);

      // The bundled pack has the same hash and must still replace the release marker.
      const bundled = yield* Effect.gen(function* () {
        return (yield* (yield* PstackPack.PstackPack).expandComposer(architect, {
          createdBy: "user",
        })).text;
      }).pipe(Effect.provide(layers.bundled));
      assert.include(bundled, `<pstack>: ${packDir}\n`);
      assert.isFalse(yield* fs.exists(markerPath));
      assert.match(bundled, /- architect runners[^\n]*"claude-fable-5-2"/);
    }).pipe(Effect.scoped),
  );

  it.effect("never falls back to the bundled pack when the provider cannot answer", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const layers = yield* makeLayers;
      const provider = yield* makeProvider();
      yield* Effect.gen(function* () {
        const pack = yield* PstackPack.PstackPack;
        assert.equal(yield* pack.catalog, undefined);
        assert.include(
          (yield* pack.expandComposer(architect, { createdBy: "user" })).text,
          "pstack is unavailable: The pstack provider 't3/pstack' is not installed.",
        );
        yield* provider.bind;
        provider.catalog[0] = { ...provider.entry, available: false };
        assert.equal(yield* pack.catalog, undefined);
        const expanded = (yield* pack.expandComposer(architect, { createdBy: "user" })).text;
        assert.include(expanded, "is installed but not running");
        assert.notInclude(expanded, "<t3_pstack>");
        assert.equal(provider.calls.length, 0);
      }).pipe(Effect.provide(layers.provider));

      const fs = yield* FileSystem.FileSystem;
      const packDir = path.join(layers.stateDir, "pstack", "pack-v4");
      const tinyChunks = servePack(content.hash, 1);
      for (const operation of [servePack("0".repeat(16)), tinyChunks]) {
        const rejected = yield* makeProvider(operation);
        const expanded = yield* Effect.gen(function* () {
          yield* rejected.bind;
          return yield* (yield* PstackPack.PstackPack).expandComposer(architect, {
            createdBy: "user",
          });
        }).pipe(Effect.provide(layers.provider));
        assert.include(
          expanded.text,
          "pstack is unavailable: The pstack provider 't3/pstack' supplied an invalid pack.",
        );
        assert.isFalse(yield* fs.exists(packDir));
        if (operation === tinyChunks) assert.lengthOf(rejected.calls, 2);
      }

      const firstChunk = yield* Deferred.make<void>();
      const nextChunk = yield* Deferred.make<void>();
      const slow = yield* makeProvider(servePack(content.hash), (input: PluginOperationInput) => {
        const { offset } = input.input as { offset: number | null };
        return offset === null
          ? Effect.void
          : Deferred.succeed(offset === 0 ? firstChunk : nextChunk, undefined).pipe(
              Effect.andThen(Effect.sleep("20 seconds")),
            );
      });
      const pending = yield* Effect.gen(function* () {
        yield* slow.bind;
        return yield* (yield* PstackPack.PstackPack).expandComposer(architect, {
          createdBy: "user",
        });
      }).pipe(Effect.provide(layers.provider), Effect.forkChild);
      yield* Deferred.await(firstChunk);
      yield* TestClock.adjust("20 seconds");
      yield* Deferred.await(nextChunk);
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(pending).pipe(
        Effect.timeout("3 seconds"),
        TestClock.withLive,
      );
      assert.include(result.text, "did not supply its pack in time");
      assert.lengthOf(slow.calls, 3);
      assert.deepEqual(yield* fs.readDirectory(path.dirname(packDir)), []);
    }).pipe(Effect.scoped),
  );
});

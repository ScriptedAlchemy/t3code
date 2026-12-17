// oxlint-disable effecttsgo/node-builtin-import -- Exercises the distribution packager with real isolated filesystem trees.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderKind } from "@t3tools/contracts";
import {
  readArtifactSelection,
  resolvePluginEnvironment,
  selectPluginEnvironment,
} from "@t3tools/plugin-api/artifact-selection";
import { canonicalArtifactJson, type PluginArtifactLock } from "@t3tools/plugin-api/artifacts";
import { browserHostPolicy } from "@t3tools/plugin-api/browser-host-policy";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import { threadContextRelease } from "@t3tools/plugin-thread-context/release";
import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  preparePluginArtifacts,
  stageInstalledPluginStore,
  stageInstalledPluginWebArtifacts,
} from "./lib/plugin-artifact-staging.ts";

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const read = (root: string) => readArtifactSelection(root).pipe(Effect.provide(platform));

async function fixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-packaged-selection-"));
  const source = NodePath.join(root, "source");
  const store = NodePath.join(root, "store");
  const destination = NodePath.join(root, "packaged/plugin-artifacts");
  const manifest = JSON.stringify({
    metaData: { publicPath: "auto", remoteEntry: { path: "", name: "remoteEntry.js" } },
    exposes: [],
    shared: [],
  });
  for (const target of ["node", "web"]) {
    await NodeFSP.mkdir(NodePath.join(source, target), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(source, target, "mf-manifest.json"), manifest);
    await NodeFSP.writeFile(NodePath.join(source, target, "remoteEntry.js"), "export {};");
  }
  const nodeEntry = "https://producer.example.test/node/mf-manifest.json";
  const webEntry = "/federation/unavailable/web/mf-manifest.json";
  const releases = {
    T3CODE_PROVIDER_PLUGINS: fixtureRelease(nodeEntry, webEntry),
    T3CODE_FEATURE_PLUGINS: threadContextRelease(nodeEntry, webEntry),
    T3CODE_UI_PLUGINS: {
      ...composerLayoutRelease(webEntry),
      contributions: [
        ...composerLayoutRelease(webEntry).contributions,
        {
          localId: "deny",
          order: 0,
          kind: "browser.navigation.deny" as const,
          origins: ["https://denied.example.test"],
        },
      ],
    },
    T3CODE_SECRET_PROVIDER_PLUGINS: {
      format: 1 as const,
      pluginId: "example/vault",
      releaseId: "v1",
      hostApiVersion: "1",
      effectVersion: "4.1.6",
      providers: [
        {
          localId: "vault",
          kind: SecretProviderKind.make("fixture_vault"),
          label: "Fixture vault",
          referencePlaceholder: "fixture://item",
          invalidReferenceMessage: "Use a fixture reference.",
          configFields: [],
        },
      ],
      artifacts: { node: { entry: nodeEntry, expose: "./secret-provider" } },
    },
  };
  const lockEntries: PluginArtifactLock["plugins"][number][] = [];
  const environment: Record<string, string> = {
    T3CODE_PLUGIN_ARTIFACT_STORE: store,
    SECRET_TEST_VALUE: "must-not-be-packaged",
  };
  for (const [key, release] of Object.entries(releases)) {
    const prepared = await preparePluginArtifacts({
      release,
      files: source,
      store,
      platforms: ["linux", "darwin", "win32"],
      architectures: ["x64", "arm64"],
      targets: {
        ...("node" in release.artifacts ? { node: "node/mf-manifest.json" } : {}),
        ...("web" in release.artifacts ? { web: "web/mf-manifest.json" } : {}),
      },
    });
    lockEntries.push(...prepared.lock.plugins);
    environment[key] = JSON.stringify({
      format: 1,
      plugins: [{ enabled: true, release: prepared.release }],
    });
  }
  const lock: PluginArtifactLock = { format: 1, plugins: lockEntries };
  environment.T3CODE_PLUGIN_ARTIFACT_LOCK = JSON.stringify(lock);
  const stage = () => stageInstalledPluginStore(destination, environment, "linux", "x64");
  return {
    root,
    source,
    store,
    destination,
    environment,
    lock,
    stage,
    async [Symbol.asyncDispose]() {
      await NodeFSP.rm(root, { recursive: true, force: true });
    },
  };
}

const makeFixture = Effect.acquireDisposable(Effect.promise(fixture));

describe("packaged plugin selection", () => {
  it.effect(
    "restores all selected catalogs without build environment and keeps preview policy after offline restart",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        yield* Effect.promise(f.stage);
        const expected = selectPluginEnvironment(f.environment);
        yield* Effect.promise(() => NodeFSP.rm(f.source, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.rm(f.store, { recursive: true }));
        expect(yield* read(f.destination)).toEqual(expected);
        const environment = resolvePluginEnvironment(yield* read(f.destination), {});
        expect(selectPluginEnvironment(environment)).toEqual(expected);
        const saved = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(f.destination, "selection.json"), "utf8"),
        );
        expect(saved).not.toContain("SECRET_TEST_VALUE");
        expect(saved).not.toContain("must-not-be-packaged");
        expect(browserHostPolicy(environment).denies("https://denied.example.test/path")).toBe(
          true,
        );
        expect(browserHostPolicy(environment).denies("https://allowed.example.test/path")).toBe(
          false,
        );
      }).pipe(Effect.scoped),
  );

  it.effect("restages a sealed store and its web assets without repeating the selection", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      yield* Effect.promise(f.stage);
      const destination = NodePath.join(f.root, "desktop", "plugin-artifacts");
      const publicRoot = NodePath.join(f.root, "desktop", "client");
      const environment = { T3CODE_PLUGIN_ARTIFACT_STORE: f.destination };
      yield* Effect.promise(async () => {
        await stageInstalledPluginStore(destination, environment, "linux", "x64");
        await stageInstalledPluginWebArtifacts(publicRoot, environment, "linux", "x64");
      });
      expect(yield* read(destination)).toEqual(selectPluginEnvironment(f.environment));
      for (const { inventorySha256 } of f.lock.plugins.slice(0, 3)) {
        const asset = NodePath.join(
          publicRoot,
          "federation/installed",
          inventorySha256,
          "web/remoteEntry.js",
        );
        expect(yield* Effect.promise(() => NodeFSP.readFile(asset, "utf8"))).toBe("export {};");
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "honors explicit replacements and empty disable values without clearing other packaged catalogs",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        yield* Effect.promise(f.stage);
        const defaults = yield* read(f.destination);
        const overridden = resolvePluginEnvironment(defaults, {
          T3CODE_PROVIDER_PLUGINS: "",
          T3CODE_FEATURE_PLUGINS: '{"format":1,"plugins":[]}',
          PATH: "/runtime/path",
        });
        expect(overridden.T3CODE_PROVIDER_PLUGINS).toBe("");
        expect(overridden.T3CODE_FEATURE_PLUGINS).toBe('{"format":1,"plugins":[]}');
        expect(overridden.T3CODE_UI_PLUGINS).toBe(defaults.T3CODE_UI_PLUGINS);
        expect(overridden.T3CODE_SECRET_PROVIDER_PLUGINS).toBe(
          defaults.T3CODE_SECRET_PROVIDER_PLUGINS,
        );
        expect(overridden.PATH).toBe("/runtime/path");
      }).pipe(Effect.scoped),
  );

  it.effect.each(["descriptor", "lock", "unknown-environment", "malformed"])(
    "rejects a %s change instead of dropping the packaged plugins",
    (change) =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        yield* Effect.promise(f.stage);
        const selectionPath = NodePath.join(f.destination, "selection.json");
        const value = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(selectionPath, "utf8")),
        );
        if (change === "descriptor") {
          const provider = JSON.parse(value.environment.T3CODE_PROVIDER_PLUGINS);
          provider.plugins[0].release.releaseId = "unlocked";
          value.environment.T3CODE_PROVIDER_PLUGINS = JSON.stringify(provider);
        }
        if (change === "unknown-environment") value.environment.OPENAI_API_KEY = "not-a-selection";
        if (change === "lock")
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(f.destination, "lock.json"),
              '{"format":1,"plugins":[]}',
            ),
          );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(selectionPath, change === "malformed" ? "{" : JSON.stringify(value)),
        );
        expect(yield* read(f.destination).pipe(Effect.flip)).toMatchObject({
          _tag: "PluginArtifactSelectionError",
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses to package unlocked selections and retains intentionally disabled descriptors",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        const selection = JSON.parse(f.environment.T3CODE_PROVIDER_PLUGINS!);
        selection.plugins[0].release.releaseId = "not-installed";
        f.environment.T3CODE_PROVIDER_PLUGINS = JSON.stringify(selection);
        yield* Effect.promise(async () => {
          await expect(f.stage()).rejects.toMatchObject({ _tag: "PluginArtifactSelectionError" });
          await expect(
            NodeFSP.stat(NodePath.join(f.destination, "selection.json")),
          ).rejects.toMatchObject({ code: "ENOENT" });
        });
        selection.plugins[0].enabled = false;
        f.environment.T3CODE_PROVIDER_PLUGINS = JSON.stringify(selection);
        f.environment.T3CODE_FEATURE_PLUGINS = "";
        f.environment.T3CODE_UI_PLUGINS = "";
        f.environment.T3CODE_SECRET_PROVIDER_PLUGINS = "";
        yield* Effect.promise(f.stage);
        expect((yield* read(f.destination)).T3CODE_PROVIDER_PLUGINS).toBe(
          canonicalArtifactJson(selection),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("keeps ordinary distributions and older packages without a selection unchanged", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      expect(yield* read(f.destination)).toEqual({});
      expect(resolvePluginEnvironment({}, { PATH: "/runtime/path" })).toEqual({
        PATH: "/runtime/path",
      });
    }).pipe(Effect.scoped),
  );
});

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import * as PluginCatalog from "./PluginCatalog.ts";
import * as ProviderPluginInstaller from "./ProviderPluginInstaller.ts";
import { featureToolName } from "./canonicalIdentity.ts";
import { installer, onCompanionHost, writeCompanion } from "./featureCompanionFixture.ts";

const official = "https://official.example.test/registry.json";
const community = "https://community.example.test/registry.json";

const listing = (
  companion: { pluginId: string; releaseId: string; pin: string },
  path: string,
) => ({
  pluginId: companion.pluginId,
  kind: "feature",
  title: companion.pluginId,
  description: "Fixture.",
  publisher: "Fixture",
  releaseId: companion.releaseId,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  effectVersion: featureHostCompatibility.effectVersion,
  platforms: ["darwin-arm64"],
  url: `${path}/federation-artifacts.json`,
  sha256: companion.pin,
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const site = yield* fs.makeTempDirectoryScoped();
  const registries = new Map<string, unknown>();
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push(url);
    if (registries.has(url)) return Promise.resolve(Response.json(registries.get(url)));
    const bytes = files.get(new URL(url).pathname);
    return Promise.resolve(new Response(bytes ?? null, { status: bytes ? 200 : 404 }));
  };
  const publishFiles = Effect.gen(function* () {
    for (const name of yield* fs.readDirectory(site, { recursive: true })) {
      const file = path.join(site, name);
      if ((yield* fs.stat(file)).type !== "File") continue;
      files.set("/" + name.replaceAll(path.sep, "/"), new Uint8Array(yield* fs.readFile(file)));
    }
  });
  const publish = (url: string, plugins: ReadonlyArray<unknown>) =>
    registries.set(url, { format: 1, name: new URL(url).hostname, plugins });
  const service = yield* PluginCatalog.PluginCatalog.pipe(
    Effect.provide(
      PluginCatalog.layer(stateDir).pipe(
        Layer.provide(
          Layer.merge(
            ProviderPluginInstaller.layer(stateDir),
            FeaturePluginInstaller.layer(stateDir),
          ),
        ),
      ),
    ),
    Effect.provideService(HostProcess.Environment, { T3CODE_PLUGIN_REGISTRY_URL: official }),
    onCompanionHost,
  );
  const online = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  return {
    stateDir,
    site,
    registries,
    publish,
    publishFiles,
    activation: fs.readFileString(path.join(stateDir, "feature-artifacts", "activation.json")),
    installed: path.join(stateDir, "feature-artifacts", "installed"),
    saved: path.join(stateDir, "plugin-registries.json"),
    requests,
    installedOnly: online(service.list({ installedOnly: true })),
    list: (refresh = false) => online(service.list({ refresh })),
    change: (input: Parameters<typeof service.change>[0]) => online(service.change(input)),
  };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))("plugin catalog", (it) => {
  it.effect("updates a plugin only from its own registry and only with the listed files", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const {
        site,
        registries,
        publish,
        publishFiles,
        activation,
        list,
        change,
        installedOnly,
        requests,
      } = yield* setup;
      const first = yield* writeCompanion(path.join(site, "v1"), { hosted: true });
      const second = yield* writeCompanion(path.join(site, "v2"), {
        hosted: true,
        releaseId: "companion-v2",
      });
      yield* publishFiles;
      const { pluginId } = first;
      publish(official, [listing(first, "v1")]);
      publish(community, [listing(second, "v2")]);
      expect((yield* installedOnly).plugins).toEqual([]);
      expect(requests).toEqual([]);
      const added = yield* change({ action: "addRegistry", url: community });
      const communityId = added.registries.find(({ url }) => url === community)!.id;
      expect(added.plugins.map(({ installed }) => installed)).toEqual([undefined, undefined]);
      const row = (result: typeof added, registryId?: string) =>
        result.plugins.find((plugin) => plugin.registryId === registryId);

      const installed = yield* change({ action: "install", registryId: "official", pluginId });
      expect(row(installed, "official")).toMatchObject({
        update: "none",
        installed: { digest: first.pin },
      });
      expect(row(installed, communityId)).toMatchObject({ update: "none" });
      expect((yield* installedOnly).plugins).toMatchObject([{ pluginId, title: first.pluginId }]);

      // Someone turned it off on purpose, so new files must not start running with the update.
      yield* change({ action: "disable", pluginId });
      publish(official, [listing(second, "v2")]);
      yield* list(true);
      const updated = yield* change({ action: "install", registryId: "official", pluginId });
      expect(row(updated, "official")?.installed).toMatchObject({
        digest: second.pin,
        enabled: false,
      });
      const { rollback } = yield* change({ action: "previewRollback", kind: "feature" });
      expect(rollback?.plugins).toEqual([
        { pluginId, releaseId: first.releaseId, digest: first.pin, enabled: false },
      ]);
      yield* change({ action: "enable", pluginId });
      const stale = yield* change({
        action: "rollback",
        kind: "feature",
        revision: rollback!.revision,
      }).pipe(Effect.flip);
      expect(stale.message).toContain("selection changed");
      publish(official, [listing(first, "v1")]);
      yield* list(true);
      yield* change({ action: "install", registryId: "official", pluginId });
      const before = yield* activation;
      const refuse = Effect.fnUntraced(function* (registryId: string, problem: string) {
        const error = yield* change({ action: "install", registryId, pluginId }).pipe(Effect.flip);
        expect(error.message).toContain(problem);
        expect(yield* activation).toBe(before);
      });
      yield* refuse(communityId, "was installed from official.example.test");

      publish(official, [{ ...listing(first, "v1"), sha256: "0".repeat(64) }]);
      expect(row(yield* list(true), "official")?.update).toBe("digest-changed");
      yield* refuse("official", "SHA-256 differs");
      publish(official, [
        { ...listing(first, "v1"), sha256: "0".repeat(64), effectVersion: "0.0.0" },
      ]);
      // A rebuild for another T3 Code version keeps its release ID and is not tampering.
      expect(row(yield* list(true), "official")?.update).toBe("none");
      publish(official, [{ ...listing(first, "v2"), sha256: second.pin }]);
      yield* list(true);
      yield* refuse("official", "but the download is");
      publish(official, [{ ...listing(second, "v2"), platforms: ["linux-x64"] }]);
      yield* list(true);
      yield* refuse("official", "only runs on Linux x64");

      // Two registries at once: the one that finishes first owns the plugin.
      yield* change({ action: "uninstall", pluginId });
      publish(official, [listing(first, "v1")]);
      yield* list(true);
      const race = yield* Effect.forEach(
        ["official", communityId],
        (registryId) => change({ action: "install", registryId, pluginId }).pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      expect(race.filter(({ _tag }) => _tag === "Success")).toHaveLength(1);
      yield* change({ action: "uninstall", pluginId });
      yield* change({ action: "install", registryId: communityId, pluginId });
      yield* change({ action: "removeRegistry", id: communityId });
      const removed = yield* change({ action: "install", registryId: "official", pluginId }).pipe(
        Effect.flip,
      );
      expect(removed.message).toContain("was installed from community.example.test");
      yield* change({ action: "uninstall", pluginId });
      yield* change({ action: "install", registryId: "official", pluginId });

      registries.clear();
      const offline = yield* list(true);
      expect(offline.registries.map(({ problem }) => problem === undefined)).toEqual([false]);
      expect(row(offline, "official")?.installed).toMatchObject({ enabled: true });
      const off = yield* change({ action: "setRegistryEnabled", id: "official", enabled: false });
      expect(row(off)?.installed).toMatchObject({ enabled: true, source: { detached: true } });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a plugin's permissions through updates from its own source only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, site, publish, publishFiles, list, change } = yield* setup;
      const release = (name: string, releaseId: string, executableWorker = false) =>
        writeCompanion(path.join(site, name), { hosted: true, releaseId, executableWorker });
      const v1 = yield* release("v1", "v1");
      const rebuilt = yield* release("v1b", "v1", true);
      const v2 = yield* release("v2", "v2");
      const v3 = yield* release("v3", "v3");
      yield* publishFiles;
      const { pluginId } = v1;
      const local = yield* installer(stateDir);
      const settingsPath = path.join(stateDir, "settings.json");
      const granted = (...plugins: ReadonlyArray<string>) => ({
        pluginGeneration: Object.fromEntries(plugins.map((id) => [id, { enabled: true }])),
        codexMcpToolApprovals: plugins.map((id) => ({
          projectId: "project",
          instanceId: "codex",
          server: "t3-code",
          tool: featureToolName(id, "search"),
        })),
      });
      const outside = "example/packaged";
      const check = Effect.fnUntraced(function* (
        label: string,
        keeps: boolean,
        step: Effect.Effect<unknown, ProviderInstallationError, FileSystem.FileSystem | Path.Path>,
      ) {
        yield* fs.writeFileString(settingsPath, encodeJson(granted(outside, pluginId)));
        yield* step;
        expect(
          yield* fs.readFileString(settingsPath).pipe(Effect.flatMap(decodeJson)),
          label,
        ).toEqual(keeps ? granted(outside, pluginId) : granted(outside));
      });
      const offer = Effect.fnUntraced(function* (
        companion: typeof v1,
        folder: string,
        publisher = "Fixture",
      ) {
        publish(official, [{ ...listing(companion, folder), publisher }]);
        yield* list(true);
        yield* change({ action: "install", registryId: "official", pluginId });
      });
      publish(community, []);

      yield* check("first install", false, offer(v1, "v1"));
      yield* check("rebuilt release", true, offer(rebuilt, "v1b"));
      yield* check("new release", true, offer(v2, "v2"));
      yield* check("disable", true, change({ action: "disable", pluginId }));
      yield* check("enable", true, change({ action: "enable", pluginId }));
      const added = yield* change({ action: "addRegistry", url: community });
      const { id } = added.registries.find(({ url }) => url === community)!;
      yield* check(
        "registry off",
        true,
        change({ action: "setRegistryEnabled", id, enabled: false }),
      );
      yield* check("registry removed", true, change({ action: "removeRegistry", id }));
      yield* check("another publisher", false, offer(v3, "v3", "Somebody else"));
      yield* check("uninstall", false, change({ action: "uninstall", pluginId }));

      yield* local.enable(path.join(site, "v1"), v1.pin);
      yield* check("local update", true, local.enable(path.join(site, "v2"), v2.pin));
      yield* check("local copy replaced from a registry", false, offer(v3, "v3"));
      yield* check("local again", false, local.enable(path.join(site, "v1"), v1.pin));
      yield* check(
        "rollback to the registry's",
        false,
        change({ action: "rollback", kind: "feature" }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("installs a plugin while another installed one cannot run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { site, publish, publishFiles, installed, change } = yield* setup;
      const broken = yield* writeCompanion(path.join(site, "a"), { hosted: true });
      const other = yield* writeCompanion(path.join(site, "b"), {
        hosted: true,
        pluginId: "example/other",
      });
      yield* publishFiles;
      publish(official, [listing(broken, "a"), listing(other, "b")]);
      yield* change({ action: "install", registryId: "official", pluginId: broken.pluginId });
      yield* fs.remove(path.join(installed, broken.inventorySha256), { recursive: true });
      const { plugins } = yield* change({
        action: "install",
        registryId: "official",
        pluginId: other.pluginId,
      });
      expect(plugins.map(({ installed }) => installed?.unavailable === undefined)).toEqual([
        false,
        true,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("remembers a plugin's registry after a crash and a failed update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { site, saved, publish, publishFiles, list, change } = yield* setup;
      const plugin = yield* writeCompanion(path.join(site, "v1"), { hosted: true });
      yield* publishFiles;
      const { pluginId } = plugin;
      publish(official, [listing(plugin, "v1")]);
      publish(community, [listing(plugin, "v1")]);
      const added = yield* change({ action: "addRegistry", url: community });
      const communityId = added.registries.find(({ url }) => url === community)!.id;
      yield* change({ action: "install", registryId: "official", pluginId });
      // A crash after activation leaves the record that install saves first.
      yield* fs.writeFileString(
        saved,
        (yield* fs.readFileString(saved)).replace(`"artifact":"${plugin.pin}",`, ""),
      );
      publish(official, [{ ...listing(plugin, "missing"), releaseId: "companion-v2" }]);
      yield* list(true);
      yield* change({ action: "install", registryId: "official", pluginId }).pipe(Effect.flip);
      const { message } = yield* change({
        action: "install",
        registryId: communityId,
        pluginId,
      }).pipe(Effect.flip);
      expect(message).toContain("was installed from official.example.test");
    }).pipe(Effect.scoped),
  );
});

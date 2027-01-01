import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import { encodeSavedRegistries, readSavedRegistries } from "@t3tools/plugin-api/provider-sources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as NetService from "@t3tools/shared/Net";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import { NATIVE_INPUT_ACCESS_FILE } from "./NativeInput.ts";
import * as PluginCatalog from "./PluginCatalog.ts";
import * as ProviderPluginInstaller from "./ProviderPluginInstaller.ts";
import { featureToolName } from "./canonicalIdentity.ts";
import { gzip, packTar } from "./companionArchiveFixture.ts";
import {
  companionPlatform,
  installer,
  onCompanionHost,
  writeCompanion,
} from "./featureCompanionFixture.ts";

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
  platforms: [`${companionPlatform}-arm64`],
  url: `${path}/federation-artifacts.json`,
  sha256: companion.pin,
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const setupCatalog = Effect.fnUntraced(function* (host?: { site: string; catalog: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const stateDir = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(stateDir);
  const site = host?.site ?? (yield* fs.makeTempDirectoryScoped());
  const registries = new Map<string, unknown>();
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const fetch: typeof globalThis.fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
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
    Effect.provideService(HostProcess.Environment, {
      T3CODE_PLUGIN_REGISTRY_URL: official,
      T3CODE_FEATURE_COMPANION_CATALOG: host?.catalog,
    }),
    onCompanionHost,
  );
  const online = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  return {
    baseDir,
    stateDir,
    site,
    registries,
    publish,
    publishFiles,
    files,
    activation: fs.readFileString(path.join(stateDir, "feature-artifacts", "activation.json")),
    installed: path.join(stateDir, "feature-artifacts", "installed"),
    saved: path.join(stateDir, "plugin-registries.json"),
    list: (refresh = false) => online(service.list({ refresh })),
    change: (input: Parameters<typeof service.change>[0]) => online(service.change(input)),
  };
});
const setup = setupCatalog();

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))("plugin catalog", (it) => {
  it.effect(
    "keeps an explicit choice across disable, clears it on uninstall and refuses stale changes",
    () =>
      Effect.gen(function* () {
        const { stateDir, site, change, list } = yield* setup;
        const provider = yield* writeCompanion(site, {
          nodeOnly: true,
          codeQuery: true,
        });
        const service = yield* installer(stateDir);
        const { pluginId, pin } = provider;
        yield* service.enable(site, pin);
        const select = {
          action: "setIntelligencePlugin",
          pluginId,
          capability: "code",
          selected: true,
        } as const;
        const options = (selected: boolean) => [
          { capability: "code", selected, overridden: false },
        ];
        const initial = (yield* list()).plugins[0];
        expect(initial?.intelligence).toEqual(options(false));
        expect(initial?.agentTools).toEqual([
          { name: featureToolName(pluginId, "code-query"), title: "Query code", access: "read" },
        ]);
        const selected = (yield* change(select)).plugins[0];
        expect(selected?.intelligence).toEqual(options(true));
        expect(selected?.agentTools).toEqual([
          {
            name: "t3_project_code_query",
            title: "Query the code graph",
            access: "read",
            native: true,
          },
        ]);
        yield* change({ ...select, pluginId: "another/plugin", selected: false }).pipe(Effect.flip);
        yield* service.disable(pluginId);
        expect((yield* list()).plugins[0]?.intelligence).toEqual(options(true));
        yield* change(select).pipe(Effect.flip);
        expect((yield* change({ ...select, selected: false })).plugins[0]?.intelligence).toEqual(
          options(false),
        );
        yield* service.enableInstalled(pluginId);
        const overridden = yield* installer(stateDir).pipe(
          Effect.provideService(HostProcess.Environment, {
            T3CODE_PROJECT_CODE_PLUGIN: pluginId,
          }),
        );
        yield* overridden.selectIntelligence(select).pipe(Effect.flip);
        yield* change(select);
        yield* service.uninstall(pluginId);
        yield* service.enable(site, pin);
        expect((yield* list()).plugins[0]?.intelligence).toEqual(options(false));
      }).pipe(Effect.scoped),
  );

  it.effect("says when a change of source clears the code search choice", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, stateDir, site, publish, publishFiles, activation, list, change } =
        yield* setup;
      const release = (releaseId: string) =>
        writeCompanion(path.join(site, releaseId), { nodeOnly: true, codeQuery: true, releaseId });
      const v1 = yield* release("v1");
      const v2 = yield* release("v2");
      const local = yield* release("v3");
      const { pluginId } = v1;
      yield* publishFiles;
      const offer = Effect.fnUntraced(function* (version: typeof v1) {
        publish(official, [listing(version, version.releaseId)]);
        yield* list(true);
        return yield* change({ action: "install", registryId: "official", pluginId });
      });
      const choose = change({
        action: "setIntelligencePlugin",
        pluginId,
        capability: "code",
        selected: true,
      });
      const choice = fs
        .readFileString(path.join(stateDir, "feature-artifacts", "intelligence.json"))
        .pipe(Effect.flatMap(decodeJson));
      const kept = { format: 1, choices: { code: pluginId } };
      const cleared = { format: 1, choices: {} };
      const enableLocally = runCliWith(
        [
          "plugins",
          "feature",
          "enable",
          path.join(site, "v3"),
          "--manifest-sha256",
          local.pin,
          "--base-dir",
          baseDir,
        ],
        { version: "0.0.0" },
      ).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            FetchHttpClient.layer,
            TestConsole.layer,
          ),
        ),
        Effect.provideService(HostProcess.Environment, { T3CODE_PLUGIN_REGISTRY_URL: official }),
        onCompanionHost,
      );
      const notice = `no longer uses ${pluginId} for code search`;

      yield* offer(v1);
      expect(yield* choose).not.toHaveProperty("notice");
      expect(yield* offer(v2), "update from its own source").not.toHaveProperty("notice");
      expect(yield* choice).toEqual(kept);

      const output = yield* enableLocally;
      expect(yield* choice).toEqual(cleared);
      expect(output).toContain(notice);
      expect(output).toContain("Settings → Plugins");

      yield* choose;
      const rolledBack = yield* change({ action: "rollback", kind: "feature" });
      expect(yield* choice).toEqual(cleared);
      expect(rolledBack).toMatchObject({ notice: expect.stringContaining(notice) });

      // The choice goes before the activation, so a change that then fails has cleared it too.
      yield* choose;
      const before = yield* activation;
      yield* fs.makeDirectory(path.join(stateDir, "settings.json"));
      const failed = yield* enableLocally.pipe(Effect.flip);
      expect(yield* activation).toBe(before);
      expect(yield* choice).toEqual(cleared);
      expect(String(failed)).toContain(notice);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the catalog usable and backs up only invalid intelligence settings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, site, list, change } = yield* setup;
      const { pluginId, pin } = yield* writeCompanion(site, { nodeOnly: true });
      const service = yield* installer(stateDir);
      yield* service.enable(site, pin);
      const root = path.join(stateDir, "feature-artifacts");
      const file = path.join(root, "intelligence.json");
      const reset = { action: "resetInvalidIntelligence" } as const;
      const broken = '{"format":1,"choices":';
      yield* fs.writeFileString(file, broken);
      const catalog = yield* list();
      expect(catalog.intelligenceProblem?.canReset).toBe(true);
      expect(catalog.plugins[0]?.pluginId).toBe(pluginId);
      expect((yield* change({ action: "disable", pluginId })).plugins[0]?.installed?.enabled).toBe(
        false,
      );
      expect((yield* change({ action: "uninstall", pluginId })).plugins).toHaveLength(0);
      expect(yield* fs.readFileString(file)).toBe(broken);
      const good = encodeJson({ format: 1, choices: { code: pluginId } });
      yield* fs.writeFileString(file, good);
      yield* change(reset).pipe(Effect.flip);
      expect(yield* fs.readFileString(file)).toBe(good);
      yield* fs.writeFileString(file, broken);
      expect((yield* change(reset)).intelligenceProblem).toBeUndefined();
      const backup = (yield* fs.readDirectory(root)).find((name) =>
        name.startsWith("intelligence-backup-"),
      );
      expect(yield* fs.readFileString(path.join(root, backup!, "intelligence.json"))).toBe(broken);
      expect(yield* fs.exists(file)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an unreadable intelligence file before removing companion approvals", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, site, list, change, activation } = yield* setup;
      const { pluginId, pin } = yield* writeCompanion(site, { nodeOnly: true });
      yield* (yield* installer(stateDir)).enable(site, pin);
      const before = yield* activation;
      const root = path.join(stateDir, "feature-artifacts");
      const pins = path.join(root, "companions.json");
      const approved = encodeJson({ format: 1, companions: { [pluginId]: pin } });
      yield* fs.writeFileString(pins, approved);
      yield* fs.makeDirectory(path.join(root, "intelligence.json"));
      yield* change({ action: "uninstall", pluginId }).pipe(Effect.flip);
      expect(yield* fs.readFileString(pins)).toBe(approved);
      expect(yield* activation).toBe(before);
      expect((yield* list()).intelligenceProblem?.canReset).toBe(false);
      yield* change({ action: "resetInvalidIntelligence" }).pipe(Effect.flip);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "lists a plugin's inline icon, and a plugin without its icon when that is no image",
    () =>
      Effect.gen(function* () {
        const { publish, list } = yield* setup;
        const plugin = (name: string, icon: unknown) => ({
          ...listing({ pluginId: `example/${name}`, releaseId: "v1", pin: "a".repeat(64) }, name),
          icon,
        });
        const good = "data:image/svg+xml;base64,PHN2Zy8+";
        publish(official, [
          plugin("good", good),
          plugin("remote", "https://tracker.example.test/icon.svg"),
          plugin("large", `data:image/png;base64,${"A".repeat(40_000)}`),
          plugin("number", 7),
        ]);
        const { plugins, registries } = yield* list();
        expect(plugins.map(({ icon }) => icon)).toEqual([good, undefined, undefined, undefined]);
        expect(registries[0]?.problem).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.effect("reports duplicate host releases and installs the one it lists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const site = yield* fs.makeTempDirectoryScoped();
      const first = yield* writeCompanion(path.join(site, "v1"), { hosted: true });
      const second = yield* writeCompanion(path.join(site, "v2"), {
        hosted: true,
        releaseId: "companion-v2",
      });
      const { publish, publishFiles, list, change } = yield* setupCatalog({
        site,
        catalog: encodeJson([
          { title: "First", source: "https://host.example.test/v1/", manifestSha256: first.pin },
          { title: "Second", source: "https://host.example.test/v2/", manifestSha256: second.pin },
        ]),
      });
      yield* publishFiles;
      publish(official, [listing(second, "v2")]);
      const listed = yield* list();
      expect(listed.plugins).toMatchObject([
        { registryId: "official", available: { digest: second.pin } },
        { registryId: "host", available: { digest: first.pin } },
      ]);
      const { pluginId } = first;
      expect(listed.registries.find(({ id }) => id === "host")?.problem).toContain(pluginId);
      const installed = yield* change({ action: "install", registryId: "host", pluginId });
      const host = installed.plugins.find(({ registryId }) => registryId === "host");
      expect(host?.installed?.digest).toBe(first.pin);
    }).pipe(Effect.scoped),
  );

  it.effect("updates a plugin only from its own registry and only with the listed files", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { site, registries, publish, publishFiles, activation, list, change } = yield* setup;
      const first = yield* writeCompanion(path.join(site, "v1"), { hosted: true });
      const second = yield* writeCompanion(path.join(site, "v2"), {
        hosted: true,
        releaseId: "companion-v2",
      });
      yield* publishFiles;
      const { pluginId } = first;
      publish(official, [listing(first, "v1")]);
      publish(community, [listing(second, "v2")]);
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
      expect(stale.message).toContain("plugins changed");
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

  it.effect("installs and updates a companion from an npm package for this platform", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { site, publish, publishFiles, files, activation, list, change } = yield* setup;
      const first = yield* writeCompanion(path.join(site, "v1"), { hosted: true });
      const second = yield* writeCompanion(path.join(site, "v2"), {
        hosted: true,
        releaseId: "companion-v2",
      });
      yield* publishFiles;
      const { pluginId } = first;
      const host = `${companionPlatform}-arm64`;
      const pack = (version: string, change: (body: Uint8Array) => Uint8Array = (body) => body) =>
        gzip(
          packTar(
            [...files].flatMap(([name, body]) =>
              name.startsWith(`/${version}/`)
                ? [
                    {
                      path: name.replace(`/${version}`, "package"),
                      body: name.endsWith("/node/remoteEntry.js") ? change(body) : body,
                    },
                  ]
                : [],
            ),
          ),
        );
      const packages = {
        v1: pack("v1"),
        v2: pack("v2"),
        changed: pack("v2", (body) => body.map((byte) => byte ^ 1)),
        truncated: pack("v2").subarray(0, -20),
      };
      files.clear();
      for (const [name, bytes] of Object.entries(packages)) files.set(`/${name}.tgz`, bytes);
      // Another host serves the packages, and only they hold the files.
      const offer = (companion: typeof first, name: string) => {
        const archives = {
          [host]: `https://packages.example.test/${name}.tgz`,
          "linux-x64": "https://packages.example.test/other.tgz",
        };
        const entry = listing(companion, "manifest-only");
        publish(official, [{ ...entry, platforms: [host, "linux-x64"], archives }]);
        return list(true);
      };
      const install = change({ action: "install", registryId: "official", pluginId });

      yield* offer(first, "v1");
      expect((yield* install).plugins[0]?.installed?.digest).toBe(first.pin);
      const before = yield* activation;
      for (const [name, problem] of [
        ["changed", "differs from inventory"],
        ["truncated", "damaged or incomplete"],
        ["v1", "differs from the trusted pin"],
      ] as const) {
        yield* offer(second, name);
        expect((yield* install.pipe(Effect.flip)).message).toContain(problem);
        expect(yield* activation).toBe(before);
      }
      yield* offer(second, "v2");
      expect((yield* install).plugins[0]?.installed?.digest).toBe(second.pin);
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
      yield* check("same files from another publisher", false, offer(v3, "v3"));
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

  it.effect("keeps native input access only for releases from the same verified publisher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, site, saved, publish, publishFiles, list, change } = yield* setup;
      const pluginId = "example/mac-windows";
      const release = (releaseId: string) =>
        writeCompanion(path.join(site, releaseId), { nativeInput: true, pluginId, releaseId });
      const first = yield* release("v1");
      const second = yield* release("v2");
      yield* publishFiles;
      const install = Effect.fnUntraced(function* (version: typeof first, publisher: string) {
        publish(official, [{ ...listing(version, version.releaseId), publisher }]);
        yield* list(true);
        yield* change({ action: "install", registryId: "official", pluginId });
      });
      const access = path.join(stateDir, NATIVE_INPUT_ACCESS_FILE);
      const grant = Effect.all([
        fs.writeFileString(access, "saved"),
        fs.writeFileString(access + ".pending", "observe"),
      ]);
      const files = Effect.all([fs.exists(access), fs.exists(access + ".pending")]);
      const rollback = change({ action: "rollback", kind: "feature" });
      yield* install(first, "Original");
      // The catalog says which installed release declares native input. No client knows an ID.
      expect(
        (yield* list(false)).plugins.flatMap((entry) =>
          entry.nativeInput ? [entry.pluginId] : [],
        ),
      ).toEqual([pluginId]);
      yield* grant;
      yield* install(second, "Original");
      yield* rollback;
      expect(yield* files).toEqual([true, true]);

      const records = yield* readSavedRegistries(stateDir);
      const setOrigins = (installs: typeof records.installs) =>
        encodeSavedRegistries({ ...records, installs }).pipe(
          Effect.flatMap((contents) => fs.writeFileString(saved, contents)),
        );
      yield* setOrigins(
        records.installs.map((record) =>
          record.artifact === second.pin ? { ...record, restored: true } : record,
        ),
      );
      const local = yield* installer(stateDir);
      yield* local.enable(path.join(site, "v2"), second.pin);
      expect(yield* files, "enable a restored release locally").toEqual([false, false]);
      yield* grant;
      yield* local.enable(path.join(site, "v1"), first.pin);
      expect(yield* files, "replace a restored release locally").toEqual([false, false]);
      yield* grant;
      yield* rollback;
      expect(yield* files, "restored origin").toEqual([false, false]);
      yield* grant;
      yield* setOrigins(records.installs.map(({ publisher: _, ...record }) => record));
      yield* rollback;
      expect(yield* files, "unknown publishers").toEqual([false, false]);
      yield* setOrigins(records.installs);
      yield* grant;
      yield* install(first, "Replacement");
      expect(yield* files, "same files from a new publisher").toEqual([false, false]);
      yield* grant;
      yield* rollback;
      expect(yield* files, "rollback across publishers").toEqual([false, false]);
      yield* grant;
      yield* fs.remove(saved);
      yield* rollback;
      expect(yield* files, "missing origins").toEqual([false, false]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["t3/external-history", "t3/model-evaluations"])(
    "revokes only %s consent when switching publishers or rolling back",
    (pluginId) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const {
          stateDir,
          site,
          saved: sources,
          publish,
          publishFiles,
          list,
          change,
        } = yield* setup;
        const release = (releaseId: string) =>
          writeCompanion(path.join(site, releaseId), { hosted: true, pluginId, releaseId });
        const first = yield* release("v1");
        const update = yield* release("v2");
        const replacement = yield* release("v3");
        yield* publishFiles;
        const install = Effect.fnUntraced(function* (version: typeof first, publisher: string) {
          publish(official, [{ ...listing(version, version.releaseId), publisher }]);
          yield* list(true);
          yield* change({ action: "install", registryId: "official", pluginId });
        });
        const settingsPath = path.join(stateDir, "settings.json");
        const settings = {
          externalHistory: { enabled: true },
          enableModelEvaluations: true,
          modelEvaluationModelSelection: { instanceId: "codex", model: "judge" },
        };
        const revoked = {
          ...settings,
          externalHistory: { enabled: pluginId !== "t3/external-history" },
          enableModelEvaluations: pluginId !== "t3/model-evaluations",
        };
        const grant = fs.writeFileString(settingsPath, encodeJson(settings));
        const saved = fs.readFileString(settingsPath).pipe(Effect.flatMap(decodeJson));
        yield* install(first, "Original");
        yield* grant;
        yield* install(update, "Original");
        expect(yield* saved).toEqual(settings);
        yield* fs.remove(sources);
        yield* change({ action: "rollback", kind: "feature" });
        expect(yield* saved, "missing publisher records").toEqual(revoked);
        yield* install(update, "Original");
        yield* grant;
        yield* install(replacement, "Replacement");
        expect(yield* saved).toEqual(revoked);
        yield* grant;
        yield* change({ action: "rollback", kind: "feature" });
        expect(yield* saved).toEqual(revoked);
        yield* grant;
        yield* change({ action: "uninstall", pluginId });
        expect(yield* saved).toEqual(revoked);
      }).pipe(Effect.scoped),
  );

  it.effect("installs a plugin while another installed one cannot run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { site, publish, publishFiles, installed, list, change } = yield* setup;
      const broken = yield* writeCompanion(path.join(site, "a"), { hosted: true });
      const other = yield* writeCompanion(path.join(site, "b"), {
        hosted: true,
        pluginId: "example/other",
      });
      yield* publishFiles;
      // One entry that T3 Code cannot read must not hide the others.
      const { effectVersion: _, ...unreadable } = { ...listing(other, "b"), pluginId: "example/x" };
      publish(official, [unreadable, listing(broken, "a"), listing(other, "b")]);
      const { registries } = yield* list(true);
      expect(registries[0]?.problem).toContain("cannot read 1 of the 3 plugins");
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

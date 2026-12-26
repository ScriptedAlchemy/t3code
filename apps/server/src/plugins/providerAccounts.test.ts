import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, rs } from "effect-rstest";
import {
  PROVIDER_PREPARATION_ENV,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import { readProviderInstallation, readProviderPin } from "@t3tools/plugin-api/installation";
import { heldProviderPlugins, readAllowedSources } from "@t3tools/plugin-api/provider-sources";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import type {
  AnyProviderDriver,
  ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../config.ts";
import * as ProviderDriverCatalog from "../provider/ProviderDriverCatalog.ts";
import { makeProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import { packProviderPlugin } from "./packPlugin.ts";
import * as PluginCatalog from "./PluginCatalog.ts";
import * as ProviderPluginInstaller from "./ProviderPluginInstaller.ts";
import { PolicyAccounts, policyAccounts } from "./machineAccounts.ts";
import { holdPluginChangeLock } from "./pluginChangeLock.ts";
import { holdUnapprovedProviders, ProviderAccountMode } from "./providerAccounts.ts";
import { ProviderCodeLoader } from "./providerPlugins.ts";
import * as ProviderPluginSource from "./ProviderPluginSource.ts";

const official = "https://official.example.test/registry.json";
const community = "https://community.example.test/registry.json";
const pluginId = "example/provider";
const driverKind = ProviderDriverKind.make("accountFixtureProvider");
const FAKE_KEY = "fake-key-not-real";

/** Stands in for the plugin's own code and records what that code is handed. */
const recorder = () => {
  const loaded: string[] = [];
  const keys: string[] = [];
  const load = (release: ProviderPluginRelease) => {
    const { pluginId, releaseId, hostApiVersion, providers } = release;
    loaded.push(releaseId);
    return Promise.resolve({
      providerPlugin: {
        pluginId,
        releaseId,
        hostApiVersion,
        target: "node",
        providers: providers.map((provider) => ({
          localId: provider.localId,
          driverKind: provider.driverKind,
          driver: {
            driverKind: provider.driverKind,
            metadata: { displayName: "Fixture", hasDefaultInstance: false },
            configSchema: Schema.Struct({}),
            defaultConfig: () => ({}),
            create: ({ instanceId, environment }: ProviderDriverCreateInput<unknown>) => {
              keys.push(...environment.map(({ value }) => `${releaseId}:${value}`));
              return Effect.fail(
                new ProviderDriverError({
                  driver: provider.driverKind,
                  instanceId,
                  detail: "Recorded.",
                }),
              );
            },
          },
        })),
      },
    });
  };
  return { loaded, keys, load };
};

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeRegistries = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({ installs: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const site = yield* fs.makeTempDirectoryScoped();
  const config = ServerConfig.layerTest(baseDir, baseDir);
  const { stateDir, settingsPath } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const registries = new Map<string, unknown>();
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const fetch: typeof globalThis.fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (registries.has(url)) return Promise.resolve(Response.json(registries.get(url)));
    const bytes = files.get(new URL(url).pathname);
    return Promise.resolve(new Response(bytes ?? null, { status: bytes ? 200 : 404 }));
  };
  let fault: string | undefined;
  const faulty = Layer.succeed(FileSystem.FileSystem, {
    ...fs,
    rename: (from, to) => fs.rename(from, fault && to.endsWith(fault) ? "/missing/x" : to),
    remove: (file, options) =>
      Effect.suspend(() =>
        fault && file.endsWith(fault) ? fs.remove("/missing/x") : fs.remove(file, options),
      ),
  });
  const installers = Layer.merge(
    ProviderPluginInstaller.layer(stateDir),
    FeaturePluginInstaller.layer(stateDir),
  ).pipe(Layer.provide(faulty));
  const services = PluginCatalog.layer(stateDir).pipe(Layer.provideMerge(installers));
  const open = Effect.all({
    catalog: PluginCatalog.PluginCatalog,
    providers: ProviderPluginInstaller.ProviderPluginInstaller,
  }).pipe(
    Effect.provide(services),
    Effect.provideService(HostProcess.Environment, { T3CODE_PLUGIN_REGISTRY_URL: official }),
  );
  const { catalog, providers } = yield* open;

  const pack = Effect.fnUntraced(function* (
    releaseId: string,
    owner = { pluginId, localId: "fixture", driverKind: driverKind as string },
    folder = releaseId,
    extraKinds: ReadonlyArray<string> = [],
  ) {
    const build = path.join(site, "build-" + folder);
    for (const target of ["node", "web"]) {
      yield* fs.makeDirectory(path.join(build, target), { recursive: true });
      yield* fs.writeFileString(
        path.join(build, target, "mf-manifest.json"),
        encodeJson({
          metaData: { publicPath: "auto", remoteEntry: { name: "remoteEntry.js", path: "" } },
          shared: [],
          exposes: [{ name: "provider" }],
          remotes: [],
        }),
      );
      yield* fs.writeFileString(path.join(build, target, "remoteEntry.js"), `/* ${folder} */`);
    }
    yield* fs.writeFileString(
      path.join(build, "provider.json"),
      encodeJson({
        format: 1,
        pluginId: owner.pluginId,
        releaseId,
        title: "Fixture provider",
        ...providerHostCompatibility,
        providers: [owner.driverKind, ...extraKinds].map((driverKind, index) => ({
          localId: index === 0 ? owner.localId : `extra${index}`,
          driverKind,
          driverOrder: 50 + index,
        })),
        artifacts: {
          node: { entry: "node/mf-manifest.json", expose: "./provider" },
          web: { entry: "web/mf-manifest.json", expose: "./provider" },
        },
      }),
    );
    const store = path.join(site, folder);
    const { lockSha256 } = yield* packProviderPlugin(build, store);
    for (const name of yield* fs.readDirectory(store, { recursive: true })) {
      const file = path.join(store, name);
      if ((yield* fs.stat(file)).type !== "File") continue;
      files.set(
        `/${folder}/` + name.replaceAll(path.sep, "/"),
        new Uint8Array(yield* fs.readFile(file)),
      );
    }
    return { releaseId, store, lockSha256 };
  });
  type Packed = Effect.Success<ReturnType<typeof pack>>;
  const publish = (url: string, { releaseId, lockSha256 }: Packed, publisher = "Fixture") =>
    registries.set(url, {
      format: 1,
      name: new URL(url).hostname,
      plugins: [
        {
          pluginId,
          kind: "provider",
          title: "Fixture provider",
          description: "Fixture.",
          publisher,
          releaseId,
          hostApiVersion: providerHostCompatibility.hostApiVersion,
          effectVersion: providerHostCompatibility.effectVersion,
          platforms: ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64"],
          url: `${releaseId}/lock.json`,
          sha256: lockSha256,
        },
      ],
    });
  const online = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  const install = (registryId: string) =>
    online(
      Effect.andThen(
        catalog.list({ refresh: true }),
        catalog.change({ action: "install", registryId, pluginId }),
      ),
    );

  const accounts: ProviderInstanceConfigMap = {
    [ProviderInstanceId.make("work")]: {
      driver: driverKind,
      displayName: "Work",
      enabled: true,
      environment: [{ name: "FIXTURE_API_KEY", value: FAKE_KEY, sensitive: true }],
    },
  };
  /** Starts T3's provider side on what is saved, and answers with what the plugin was handed. */
  const startAnd = Effect.fnUntraced(function* (
    whileRunning: Effect.Effect<void, PlatformError.PlatformError> = Effect.void,
    /** What an earlier server of the same desktop launch left out. */
    heldBefore: ReadonlyArray<string> = [],
  ) {
    const { loaded: loadedReleases, keys, load } = recorder();
    const { reason, page, held } = yield* Effect.gen(function* () {
      const loaded = yield* ProviderDriverCatalog.ProviderDriverCatalog;
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: loaded.drivers.filter(
          (driver): driver is AnyProviderDriver => driver.driverKind === driverKind,
        ),
        configMap: accounts,
        blockedReason: (driver) => loaded.held?.reason(driver),
      });
      const { installation } = yield* ProviderPluginSource.current;
      const { selection } = yield* ProviderPluginSource.current;
      const window = yield* heldProviderPlugins(
        stateDir,
        {
          pointer: yield* readProviderPin(stateDir).pipe(
            Effect.map((pin) => (pin === "none" ? undefined : pin)),
          ),
          plugins: selection?.plugins ?? [],
        },
        new Set(heldBefore),
      );
      // The desktop window decides by itself, before the server runs.
      expect([...window]).toEqual(
        (yield* ProviderPluginSource.current).waiting.map(({ pluginId }) => pluginId),
      );
      yield* whileRunning;
      yield* (yield* ProviderPluginSource.current).rememberAccounts;
      return {
        reason: (yield* registry.listUnavailable)[0]?.unavailableReason,
        held: loaded.held,
        // What the page is offered. Its plugins run with the user's session.
        page: {
          plugins: installation?.selection.plugins.map(({ release }) => release.releaseId) ?? [],
          files: installation?.webFiles.size ?? 0,
        },
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ProviderDriverCatalog.layer.pipe(
          Layer.provideMerge(ProviderPluginSource.layer),
          Layer.provide(
            Layer.effect(
              ServerConfig.ServerConfig,
              Effect.map(ServerConfig.ServerConfig, (server) => ({
                ...server,
                heldProviderPlugins: heldBefore,
              })),
            ).pipe(Layer.provide(config)),
          ),
          Layer.merge(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ProviderCodeLoader, load),
    );
    return { loaded: loadedReleases, keys, reason, page, held };
  });
  const start = startAnd();
  /** What the installed row of the Plugins page asks. */
  const waiting = online(catalog.list()).pipe(
    Effect.map(({ plugins }) => plugins.find(({ installed }) => installed)?.accountRequest),
  );
  const answer = Effect.gen(function* () {
    const request = yield* waiting;
    expect(request).toBeDefined();
    yield* online(catalog.change({ action: "allowAccounts", pluginId, source: request!.source }));
    expect(yield* waiting).toBeUndefined();
    return request!;
  });
  const state = (name: string) => path.join(stateDir, name);
  const ownKeys = state("secrets") + `/provider-plugin-${encodeURIComponent(pluginId)}.bin`;
  /** What a desktop window leaves out when it loads before the server has started. */
  const windowFirst = Effect.gen(function* () {
    const pointer = yield* readProviderPin(stateDir);
    if (pointer === "none") return [];
    const installed = yield* readProviderInstallation(stateDir, pointer);
    return [
      ...(yield* heldProviderPlugins(stateDir, {
        pointer,
        plugins: installed!.selection.plugins,
      })),
    ];
  });
  const approvals = Effect.map(readAllowedSources(stateDir), (saved) =>
    saved === "absent" ? saved : saved.map(({ source, driverKinds }) => [source, driverKinds]),
  );
  return {
    fs,
    state,
    stateDir,
    runningServer: Effect.map(Layer.build(services), Context.get(PluginCatalog.PluginCatalog)),
    ownKeys,
    saveOwnKeys: Effect.andThen(
      fs.makeDirectory(state("secrets"), { recursive: true }),
      fs.writeFileString(ownKeys, "fake"),
    ),
    waiting,
    /** The files as a version of T3 Code that never asked leaves them. */
    beforeUpgrade: Effect.andThen(
      fs.remove(state("provider-account-sources.json")),
      fs.remove(state("plugin-artifacts/account-approvals-started")),
    ),
    release: (pointer: Effect.Success<ReturnType<typeof readProviderPin>>) =>
      Effect.map(
        readProviderInstallation(stateDir, pointer),
        (installed) => installed!.selection.plugins[0]!.release,
      ),
    /** A server that starts now, and what its page says about a restart. */
    needsRestart: Effect.map(open, (server) =>
      Effect.map(online(server.catalog.list()), ({ restartRequired, plugins }) => ({
        restartRequired,
        startsAfterRestart: plugins.find(({ installed }) => installed)?.startsAfterRestart,
      })),
    ),
    providers,
    pack,
    publish,
    install,
    windowFirst,
    approvals,
    start,
    startAnd,
    /** What an older T3 Code leaves behind: it switches the files and knows nothing of approvals. */
    olderVersion: Effect.fnUntraced(function* (pointer: "none" | object) {
      const file = state("plugin-artifacts/activation.json");
      const saved = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, encodeJson({ ...decodeRecord(saved), active: pointer }));
      return saved;
    }),
    answer,
    uses: (releaseId: string) =>
      Effect.map(start, ({ keys, page }) => {
        expect(keys).toEqual([`${releaseId}:${FAKE_KEY}`]);
        expect(page.plugins).toEqual([releaseId]);
      }),
    held: Effect.map(start, ({ loaded, keys, reason, page }) => {
      expect({ loaded, keys }).toEqual({ loaded: [], keys: [] });
      expect(page).toEqual({ plugins: [], files: 0 });
      expect(reason).toContain("until you allow it");
    }),
    breakWrites: (name: string | undefined) => {
      fault = name;
    },
    change: (input: Parameters<typeof catalog.change>[0]) => online(catalog.change(input)),
    addCommunity: online(catalog.change({ action: "addRegistry", url: community })).pipe(
      Effect.map(({ registries }) => registries.find(({ url }) => url === community)!.id),
    ),
    saveAccount: fs.writeFileString(settingsPath, encodeJson({ providerInstances: accounts })),
    saveSettings: (providerInstances: unknown) =>
      fs.writeFileString(settingsPath, encodeJson({ providerInstances })),
  };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("provider accounts", (it) => {
  it.effect(
    "holds a saved account and its key back from another registry until the user agrees",
    () =>
      Effect.gen(function* () {
        const t = yield* setup;
        t.publish(official, yield* t.pack("v1"));
        t.publish(community, yield* t.pack("other"), "Somebody else");
        const communityId = yield* t.addCommunity;
        yield* t.install("official");
        yield* t.startAnd(t.saveAccount);
        yield* t.uses("v1");

        yield* t.change({ action: "uninstall", pluginId });
        yield* t.install(communityId);
        yield* t.held;
        expect((yield* t.start).reason).toContain(
          `Fixture provider now comes from ${community}, publisher "Somebody else"`,
        );
        yield* t
          .change({ action: "allowAccounts", pluginId, source: "something else" })
          .pipe(Effect.flip);
        yield* t.held;
        const needsRestart = yield* t.needsRestart;
        expect(yield* needsRestart).toEqual({ restartRequired: false });
        const { held } = yield* t.start;
        expect(yield* t.answer).toMatchObject({
          publisher: "Somebody else",
          registry: "community.example.test",
          url: community,
          accounts: ["Work"],
          previous: { origin: "registry", publisher: "Fixture", url: official },
        });
        // That server still runs without the plugin.
        expect(yield* needsRestart).toEqual({ restartRequired: true, startsAfterRestart: true });
        const changed = rs.fn();
        held!.onChange.add(changed);
        held!.allow(pluginId);
        expect(changed).toHaveBeenCalledOnce();
        expect(held!.reason(driverKind)).toMatch(/^Restart T3 Code to use this account/);
        yield* t.uses("other");
      }).pipe(Effect.scoped),
  );

  it.effect("loads a plugin allowed in a desktop app with its restart, not after a crash", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const v1 = yield* t.pack("v1");
      const copy = yield* t.pack("v1", undefined, "copy");
      yield* t.providers.addPinned(v1.store, v1.lockSha256);
      yield* t.startAnd(t.saveAccount);
      yield* t.providers.addPinned(copy.store, copy.lockSha256);
      yield* t.held;
      yield* t.answer;
      // The server crashed. The window still runs without the plugin, so this one does too.
      const again = yield* t.startAnd(Effect.void, [pluginId]);
      expect({ loaded: again.loaded, keys: again.keys, page: again.page }).toEqual({
        loaded: [],
        keys: [],
        page: { plugins: [], files: 0 },
      });
      expect(again.reason).toMatch(/^Restart T3 Code to use this account/);
      yield* t.uses("v1");
    }).pipe(Effect.scoped),
  );

  it.effect("asks for a new source only, through updates, rollback and reinstall", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const v1 = yield* t.pack("v1");
      const v2 = yield* t.pack("v2");
      const v3 = yield* t.pack("v3");
      t.publish(official, v1);
      yield* t.install("official");
      yield* t.startAnd(t.saveAccount);
      t.publish(official, v2);
      yield* t.install("official");
      yield* t.uses("v2");
      yield* t.providers.disable(pluginId);
      yield* t.providers.enable(pluginId);
      yield* t.uses("v2");

      t.publish(official, v3, "Somebody else");
      yield* t.install("official");
      yield* t.held;
      yield* t.providers.rollback();
      yield* t.uses("v2");
      yield* t.providers.rollback();
      yield* t.held;
      yield* t.answer;
      yield* t.uses("v3");

      // The same files again, so nothing but the permission says that this server must restart.
      const needsRestart = yield* t.needsRestart;
      yield* t.change({ action: "uninstall", pluginId });
      yield* t.install("official");
      expect(yield* needsRestart).toEqual({ restartRequired: true });
      yield* t.held;
      yield* t.answer;
      yield* t.uses("v3");
      yield* t.providers.addPinned(v1.store, v1.lockSha256);
      yield* t.held;
    }).pipe(Effect.scoped),
  );

  it.effect("does not hand an account made with one source to an earlier one that had none", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const v1 = yield* t.pack("v1");
      t.publish(official, yield* t.pack("other"));
      yield* t.providers.addPinned(v1.store, v1.lockSha256);
      expect((yield* t.start).loaded).toEqual(["v1"]);
      yield* t.install("official");
      yield* t.answer;
      yield* t.saveAccount;
      yield* t.uses("other");
      yield* t.providers.rollback();
      yield* t.held;
      yield* t.providers.rollback();
      yield* t.uses("other");
    }).pipe(Effect.scoped),
  );

  it.effect("asks when an account appears between an install and the restart", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const v1 = yield* t.pack("v1");
      yield* t.providers.addPinned(v1.store, v1.lockSha256);
      yield* t.start;
      // Until the restart the old plugin still runs, so this account is made with it.
      yield* t.change({ action: "uninstall", pluginId });
      t.publish(official, yield* t.pack("other"));
      yield* t.install("official");
      yield* t.saveAccount;
      yield* t.held;
    }).pipe(Effect.scoped),
  );

  it.effect("does not load a plugin that a built-in account or provider type would reach", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const v1 = yield* t.pack("v1");
      const other = yield* t.pack("other");
      yield* t.saveSettings({
        // A plugin chosen to prepare this account could send its key to another server.
        codex_work: {
          driver: "codex",
          environment: [{ name: PROVIDER_PREPARATION_ENV, value: pluginId }],
        },
      });
      yield* t.providers.addPinned(v1.store, v1.lockSha256);
      expect((yield* t.start).loaded).toEqual([]);
      yield* t.saveSettings({});
      expect((yield* t.start).loaded).toEqual(["v1"]);
      t.publish(official, other);
      yield* t.install("official");
      // Even without a saved account, the last source may have used a sign-in kept elsewhere.
      expect((yield* t.start).loaded).toEqual([]);

      // Keys a plugin keeps in its own settings are saved under its id as well.
      yield* t.change({ action: "uninstall", pluginId });
      yield* t.saveOwnKeys;
      yield* t.install("official");
      expect((yield* t.start).loaded).toEqual([]);
      yield* t.change({ action: "uninstall", pluginId });
      yield* t.fs.remove(t.ownKeys);
      yield* t.install("official");
      expect((yield* t.start).loaded).toEqual(["other"]);

      const takeover = yield* t.pack("takeover", {
        pluginId: "t3/builtin",
        localId: "codex",
        driverKind: "codex",
      });
      yield* t.providers.install(takeover.store, takeover.lockSha256);
      expect((yield* t.start).loaded).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("holds in a window that opens first what the server's first start holds", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      yield* t.start;
      yield* t.saveAccount;
      yield* t.beforeUpgrade;
      expect(yield* t.windowFirst).toEqual([]);
      yield* t.uses("v1");
      // The last version crashed in the middle of an install.
      yield* t.beforeUpgrade;
      const records = yield* t.fs.readFileString(t.state("plugin-registries.json"));
      yield* t.fs.writeFileString(
        t.state("plugin-registries.json"),
        records.replace(/"artifact":"[a-f0-9]{64}",?/, ""),
      );
      expect(yield* t.windowFirst).toEqual([pluginId]);
      yield* t.held;
      expect(yield* t.windowFirst).toEqual([pluginId]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks about files it cannot trace, even when no account is saved", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      expect((yield* t.start).loaded).toEqual(["v1"]);
      yield* t.fs.writeFileString(t.state("plugin-registries.json"), "{");
      expect((yield* t.start).loaded).toEqual([]);
      // Nor does it approve them when it knows no earlier source to compare with.
      yield* t.beforeUpgrade;
      expect((yield* t.start).loaded).toEqual([]);
      expect(yield* t.windowFirst).toEqual([pluginId]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes missing approvals for lost ones, not for an upgrade", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      yield* t.startAnd(t.saveAccount);
      yield* t.uses("v1");
      yield* t.fs.remove(t.state("provider-account-sources.json"));
      expect(yield* t.windowFirst).toEqual([pluginId]);
      yield* t.held;
      // A change that finds none does not trust what is installed either.
      yield* t.fs.remove(t.state("provider-account-sources.json"), { force: true });
      yield* t.change({ action: "disable", pluginId });
      yield* t.change({ action: "enable", pluginId });
      yield* t.held;
      yield* t.answer;
      yield* t.uses("v1");
    }).pipe(Effect.scoped),
  );

  it.effect("asks about an added provider type only when it already has an account", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      yield* t.startAnd(t.saveAccount);
      yield* t.uses("v1");
      const allowed = yield* t.approvals;
      // Keys the plugin saves itself belong to the source that is allowed already.
      yield* t.startAnd(t.saveOwnKeys);
      t.publish(official, yield* t.pack("v2", undefined, "v2", ["unusedKind"]));
      yield* t.install("official");
      // An install grants nothing by itself, and takes nothing from the user's own answer.
      expect(yield* t.approvals).toEqual(allowed);
      expect(yield* t.waiting).toBeUndefined();
      yield* t.uses("v2");

      yield* t.saveSettings({
        work: { driver: driverKind, displayName: "Work" },
        other: { driver: "leftoverKind", displayName: "Leftover" },
      });
      t.publish(official, yield* t.pack("v3", undefined, "v3", ["unusedKind", "leftoverKind"]));
      const refused = yield* t
        .install("official")
        .pipe(Effect.provideService(ProviderAccountMode, "refuse"), Effect.flip);
      expect(refused.message).toContain("(Leftover)");
      yield* t.uses("v2");
      yield* t.install("official").pipe(Effect.provideService(ProviderAccountMode, "allow"));
      yield* t.uses("v3");
    }).pipe(Effect.scoped),
  );

  it.effect("does not approve at a start what a running change replaces", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      const before = yield* t.approvals;
      yield* Effect.gen(function* () {
        yield* holdPluginChangeLock(t.stateDir);
        // Another process is changing the plugins. This start waits a little, then grants nothing.
        expect((yield* t.start).loaded).toEqual([]);
        expect(yield* t.approvals).toEqual(before);
      }).pipe(Effect.scoped);
      expect((yield* t.start).loaded).toEqual(["v1"]);

      // A start that read its plugins before a change finished must not grant the old ones either.
      const old = yield* readProviderPin(t.stateDir);
      yield* t.change({ action: "uninstall", pluginId });
      t.publish(community, yield* t.pack("other"), "Somebody else");
      yield* t.install(yield* t.addCommunity);
      const release = yield* t.release(old);
      const requests = yield* holdUnapprovedProviders(t.stateDir, {
        pointer: old === "none" ? undefined : old,
        plugins: [{ enabled: true, release }],
      });
      expect(requests.map(({ pluginId }) => pluginId)).toEqual([pluginId]);
      expect(yield* t.approvals).not.toContainEqual([`["${official}","Fixture"]`, [driverKind]]);
    }).pipe(Effect.scoped),
  );

  it.effect("gives the change lock back after a change, so another process can go on", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      // A server that keeps running afterwards, unlike the command line.
      const server = yield* t.runningServer;
      yield* server.change({ action: "disable", pluginId });
      expect(yield* t.fs.exists(t.state("plugin-changes.selection-lock"))).toBe(false);
      yield* t.start;
      expect(yield* t.fs.exists(t.state("plugin-changes.selection-lock"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("ends an approval before the new selection is saved", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      yield* t.startAnd(t.saveAccount);
      yield* t.uses("v1");
      // Whatever fails between the two steps leaves the account held, never open.
      t.breakWrites("activation.json");
      yield* t.change({ action: "uninstall", pluginId }).pipe(Effect.flip);
      t.breakWrites(undefined);
      yield* t.held;
    }).pipe(Effect.scoped),
  );

  it.effect("counts accounts it cannot see in the settings, or cannot read", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const other = yield* t.pack("other");
      const v1 = yield* t.pack("v1");
      /** Replaces the source while `accounts` holds, and answers with what the next start loads. */
      const replace = Effect.fnUntraced(function* (
        accounts: Effect.Effect<void, PlatformError.PlatformError> = Effect.void,
        managed: typeof PolicyAccounts.Service = Effect.succeed([]),
      ) {
        yield* t.saveSettings({});
        yield* t.change({ action: "uninstall", pluginId }).pipe(Effect.ignore);
        t.publish(official, v1);
        yield* t.install("official");
        expect((yield* t.start).loaded).toEqual(["v1"]);
        t.publish(official, other, "Somebody else");
        yield* accounts;
        yield* t.change({ action: "uninstall", pluginId });
        return yield* Effect.gen(function* () {
          yield* t.install("official");
          const { loaded } = yield* t.start;
          return { loaded, accounts: (yield* t.waiting)?.accounts };
        }).pipe(Effect.provideService(PolicyAccounts, managed));
      });
      expect(yield* replace()).toEqual({ loaded: ["other"], accounts: undefined });
      const broken = t.fs.writeFileString(t.state("settings.json"), "{ no settings");
      expect(yield* replace(broken)).toEqual({ loaded: [], accounts: [] });
      expect(yield* replace(undefined, Effect.undefined)).toEqual({ loaded: [], accounts: [] });
      const managed = policyAccounts({
        schemaVersion: 1,
        organization: "Example Corp",
        settings: {
          "providerInstances.team": {
            locked: true,
            value: { driver: driverKind, displayName: "Team" },
          },
        },
      });
      expect(yield* replace(undefined, Effect.succeed(managed))).toEqual({
        loaded: [],
        accounts: ["Team"],
      });
      const key = "ACCOUNT_FIXTURE_PROVIDER_API_KEY";
      const found = yield* t.waiting.pipe(
        Effect.provideService(HostProcess.Environment, {
          [key]: FAKE_KEY,
          CODEX_API_KEY: FAKE_KEY,
        }),
      );
      expect(found?.accounts).toEqual([key]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not count a source restored after a crash as one the user allowed", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const saved = t.state("plugin-registries.json");
      const editRecords = (edit: (installs: ReadonlyArray<object>) => ReadonlyArray<object>) =>
        t.fs.readFileString(saved).pipe(
          Effect.flatMap(decodeRegistries),
          Effect.flatMap((file) =>
            t.fs.writeFileString(saved, encodeJson({ ...file, installs: edit(file.installs) })),
          ),
        );
      const forgetFiles = editRecords((installs) =>
        installs.map((record) => ({ ...record, artifact: undefined })),
      );
      const v1 = yield* t.pack("v1");
      const copy = yield* t.pack("v1", undefined, "copy");
      t.publish(official, v1);
      yield* t.install("official");
      yield* t.startAnd(t.saveAccount);
      yield* t.uses("v1");

      // A crash after the new files went live. The next change ties the record back to them.
      yield* forgetFiles;
      yield* t.held;
      yield* t.change({ action: "disable", pluginId });
      yield* t.change({ action: "enable", pluginId });
      yield* t.held;
      expect(yield* t.answer).toMatchObject({
        publisher: "Fixture",
        registry: "official.example.test",
      });
      yield* t.uses("v1");
      t.publish(official, yield* t.pack("v2"));
      yield* t.install("official");
      yield* t.uses("v2");

      // A crash before that leaves the old files, whose source is still known.
      yield* editRecords((installs) => {
        const last = installs.at(-1) as { readonly artifact: string };
        const { artifact, ...unfinished } = last;
        return [...installs, { ...unfinished, registryUrl: community, replaces: artifact }];
      });
      yield* t.uses("v2");

      // The leftover record names the release id of a local copy that it knows nothing about.
      t.publish(official, v1);
      yield* t.install("official");
      yield* forgetFiles;
      yield* t.providers.addPinned(copy.store, copy.lockSha256);
      yield* t.held;
      yield* t.change({ action: "disable", pluginId });
      yield* t.change({ action: "enable", pluginId });
      yield* t.held;
    }).pipe(Effect.scoped),
  );

  it.effect("asks about another local copy, but not about the same files again", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const v1 = yield* t.pack("v1");
      const changed = yield* t.pack("v1", undefined, "changed");
      const add = ({ store, lockSha256 }: typeof v1) =>
        t.providers
          .addPinned(store, lockSha256)
          .pipe(Effect.provideService(ProviderAccountMode, "refuse"));
      yield* add(v1);
      yield* t.startAnd(t.saveAccount);
      yield* t.uses("v1");
      yield* add(v1);
      yield* t.uses("v1");
      // The same id and release, with other code.
      expect((yield* add(changed).pipe(Effect.flip)).message).toContain("(Work)");
      yield* t.uses("v1");

      // The first version that asked gave all local copies one key.
      const file = t.state("provider-account-sources.json");
      const old = encodeJson({
        format: 1,
        allowed: [{ pluginId, source: "local", driverKinds: [driverKind] }],
      });
      yield* t.fs.writeFileString(file, old);
      expect(yield* t.windowFirst).toEqual([]);
      yield* t.uses("v1");
      yield* t.fs.writeFileString(file, old);
      yield* add(changed).pipe(Effect.flip);
      yield* t.providers.addPinned(changed.store, changed.lockSha256);
      yield* t.held;
      yield* t.answer;
      yield* t.uses("v1");

      // Which copy it meant is unknown while the records are, and is not the next one either.
      yield* t.providers.addPinned(v1.store, v1.lockSha256);
      yield* t.fs.writeFileString(file, old);
      yield* t.fs.writeFileString(t.state("plugin-registries.json"), "{");
      yield* t.providers.addPinned(changed.store, changed.lockSha256);
      yield* t.fs.remove(t.state("plugin-registries.json"));
      yield* t.held;
    }).pipe(Effect.scoped),
  );

  it.effect(
    "does not count its own approval for an account that came while something else ran",
    () =>
      Effect.gen(function* () {
        const t = yield* setup;
        const other = yield* t.pack("other");
        yield* t.providers.addPinned(other.store, other.lockSha256);
        const otherPin = yield* readProviderPin(t.stateDir);
        t.publish(official, yield* t.pack("v1"));
        yield* t.change({ action: "uninstall", pluginId });
        yield* t.install("official");
        expect((yield* t.start).loaded).toEqual(["v1"]);

        // An older version runs the other plugin, an account is made with that, and it goes back.
        const mine = yield* t.olderVersion(otherPin as object);
        yield* t.saveAccount;
        yield* t.fs.writeFileString(t.state("plugin-artifacts/activation.json"), mine);
        expect(yield* t.windowFirst).toEqual([pluginId]);
        yield* t.held;
        yield* t.held;
        yield* t.answer;
        yield* t.uses("v1");
      }).pipe(Effect.scoped),
  );

  it.effect("keeps its own approval for accounts and keys that came while the source ran", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      yield* t.startAnd(t.saveOwnKeys);
      expect((yield* t.start).loaded).toEqual(["v1"]);
      yield* t.startAnd(t.saveAccount);
      yield* t.uses("v1");
      yield* t.fs.writeFileString(t.state("settings.json"), "{ no settings");
      expect((yield* t.start).loaded).toEqual([]);
      yield* t.saveAccount;
      yield* t.uses("v1");
      // The user's answer covers every later account as well.
      yield* t.saveSettings({
        work: { driver: driverKind, displayName: "Work" },
        later: { driver: driverKind, displayName: "Later" },
      });
      yield* t.held;
      yield* t.answer;
      yield* t.saveSettings({ last: { driver: driverKind, displayName: "Last" } });
      expect((yield* t.start).loaded).toEqual(["v1"]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads the administrator's policy once, and again after a failure", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      t.publish(official, yield* t.pack("v1"));
      yield* t.install("official");
      let reads = 0;
      let works = false;
      const policy = Effect.sync(() => {
        reads += 1;
        return works ? [] : undefined;
      });
      yield* Effect.gen(function* () {
        expect(yield* t.waiting).toBeDefined();
        expect(yield* t.waiting).toBeDefined();
        works = true;
        expect(yield* t.waiting).toBeUndefined();
        const before = reads;
        yield* t.waiting;
        yield* t.start;
        yield* t.waiting;
        expect(reads).toBe(before);
      }).pipe(Effect.provideService(PolicyAccounts, policy));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps accounts held when a record cannot be read or a step fails", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const v1 = yield* t.pack("v1");
      const other = yield* t.pack("other");
      yield* t.providers.addPinned(v1.store, v1.lockSha256);
      // Older versions saved no sources. What already uses the accounts goes on without asking.
      yield* t.saveAccount;
      yield* t.beforeUpgrade;
      yield* t.uses("v1");

      yield* t.fs.writeFileString(t.state("plugin-registries.json"), "{");
      yield* t.held;
      yield* t.fs.remove(t.state("plugin-registries.json"));
      yield* t.uses("v1");
      const sources = yield* t.fs.readFileString(t.state("provider-account-sources.json"));
      yield* t.fs.writeFileString(t.state("provider-account-sources.json"), "{");
      yield* t.held;
      yield* t.fs.writeFileString(t.state("provider-account-sources.json"), sources);
      yield* t.uses("v1");

      t.publish(official, other, "Fix\u001b[2Jture");
      const get = (mode: "refuse" | "allow") =>
        t.install("official").pipe(Effect.provideService(ProviderAccountMode, mode));
      const refused = yield* get("refuse").pipe(Effect.flip);
      expect(refused.message).toContain(`${official}, publisher "Fix [2Jture"`);
      expect(refused.message).toContain("(Work). Nothing was changed.");
      expect(refused.message).toContain("--allow-accounts");
      yield* t.uses("v1");
      t.breakWrites("activation.json");
      yield* get("allow").pipe(Effect.flip);
      t.breakWrites(undefined);
      yield* t.uses("v1");
      yield* get("allow");
      yield* t.uses("other");

      yield* t.change({ action: "uninstall", pluginId });
      t.breakWrites("provider-account-sources.json");
      yield* get("allow").pipe(Effect.flip);
      t.breakWrites(undefined);
      yield* t.install("official").pipe(Effect.ignore);
      yield* t.held;
      yield* get("allow");
      yield* t.uses("other");
    }).pipe(Effect.scoped),
  );
});

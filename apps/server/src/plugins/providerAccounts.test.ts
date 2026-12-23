import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  PROVIDER_PREPARATION_ENV,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts";
import { readProviderPin } from "@t3tools/plugin-api/installation";
import { heldProviderPlugins } from "@t3tools/plugin-api/provider-sources";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import type {
  AnyProviderDriver,
  ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ProviderDriverCatalog from "../provider/ProviderDriverCatalog.ts";
import { makeProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import { packProviderPlugin } from "./packPlugin.ts";
import * as PluginCatalog from "./PluginCatalog.ts";
import * as ProviderPluginInstaller from "./ProviderPluginInstaller.ts";
import { ProviderAccountMode } from "./providerAccounts.ts";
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
        providers: [{ localId: owner.localId, driverKind: owner.driverKind, driverOrder: 50 }],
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
  const start = Effect.gen(function* () {
    const { loaded: loadedReleases, keys, load } = recorder();
    const { reason, page } = yield* Effect.gen(function* () {
      const loaded = yield* ProviderDriverCatalog.ProviderDriverCatalog;
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: loaded.drivers.filter(
          (driver): driver is AnyProviderDriver => driver.driverKind === driverKind,
        ),
        configMap: accounts,
        blockedReason: (driver) => loaded.heldAccounts?.get(driver),
      });
      const { installation } = yield* ProviderPluginSource.current;
      const { selection } = yield* ProviderPluginSource.current;
      const window = yield* heldProviderPlugins(stateDir, {
        pointer: yield* readProviderPin(stateDir).pipe(
          Effect.map((pin) => (pin === "none" ? undefined : pin)),
        ),
        plugins: selection?.plugins ?? [],
      });
      // The desktop window decides by itself, before the server runs.
      expect([...window]).toEqual(
        (yield* ProviderPluginSource.current).waiting.map(({ pluginId }) => pluginId),
      );
      return {
        reason: (yield* registry.listUnavailable)[0]?.unavailableReason,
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
          Layer.provide(config),
          Layer.merge(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ProviderCodeLoader, load),
    );
    return { loaded: loadedReleases, keys, reason, page };
  });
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
  return {
    fs,
    state,
    /** A server that starts now, and whether its page asks for a restart. */
    needsRestart: Effect.map(open, (server) =>
      Effect.map(online(server.catalog.list()), ({ restartRequired }) => restartRequired),
    ),
    providers,
    pack,
    publish,
    install,
    start,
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
        yield* t.start;
        yield* t.saveAccount;
        yield* t.uses("v1");

        yield* t.change({ action: "uninstall", pluginId });
        yield* t.install(communityId);
        yield* t.held;
        expect((yield* t.start).reason).toContain(
          "Fixture provider now comes from Somebody else in community.example.test",
        );
        yield* t
          .change({ action: "allowAccounts", pluginId, source: "something else" })
          .pipe(Effect.flip);
        yield* t.held;
        const needsRestart = yield* t.needsRestart;
        expect(yield* needsRestart).toBe(false);
        expect(yield* t.answer).toMatchObject({
          publisher: "Somebody else",
          registry: "community.example.test",
          url: community,
          accounts: ["Work"],
        });
        // That server still runs without the plugin.
        expect(yield* needsRestart).toBe(true);
        yield* t.uses("other");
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
      yield* t.start;
      yield* t.saveAccount;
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

      yield* t.change({ action: "uninstall", pluginId });
      yield* t.install("official");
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
      yield* t.fs.makeDirectory(t.state("secrets"), { recursive: true });
      const own = t.state("secrets") + `/provider-plugin-${encodeURIComponent(pluginId)}.bin`;
      yield* t.fs.writeFileString(own, "fake");
      yield* t.install("official");
      expect((yield* t.start).loaded).toEqual([]);
      yield* t.change({ action: "uninstall", pluginId });
      yield* t.fs.remove(own);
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
      yield* t.start;
      yield* t.saveAccount;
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

  it.effect("keeps accounts held when a record cannot be read or a step fails", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const v1 = yield* t.pack("v1");
      const other = yield* t.pack("other");
      yield* t.providers.addPinned(v1.store, v1.lockSha256);
      // Older versions saved no sources. What already uses the accounts goes on without asking.
      yield* t.saveAccount;
      yield* t.fs.remove(t.state("provider-account-sources.json"));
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
      expect(refused.message).toContain("Fix [2Jture in official.example.test");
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

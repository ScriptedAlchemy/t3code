import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderPreparationDeclaration } from "@t3tools/plugin-api/provider-preparation";
import {
  BUILT_IN_PROVIDER_PLUGIN_ID,
  type ProviderOwnership,
  type ProviderPluginRelease,
  type ProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import { CursorDriver } from "@t3tools/provider-cursor/server";
import { FixtureDriver } from "@t3tools/provider-fixture/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { BUILT_IN_DRIVERS, BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";
import { loadProviderPlugins } from "./providerPlugins.ts";
import { createPreparedProviderInputs, withProviderPreparations } from "./providerPreparation.ts";
import { makeProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";

const fixtureKind = ProviderDriverKind.make("fixtureProvider");
const fixtureDriver = {
  ...CursorDriver,
  driverKind: fixtureKind,
  metadata: { ...CursorDriver.metadata, displayName: "Fixture provider" },
};
const driverKinds = BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind);
const usageKinds = BUILT_IN_USAGE_DRIVERS.map(({ driverKind }) => driverKind);
const entry = "https://plugins.example.test/fixture/v1/mf-manifest.json";

const release = (overrides: Partial<ProviderPluginRelease> = {}): ProviderPluginRelease => ({
  format: 1,
  pluginId: "example/provider",
  releaseId: "fixture-v1",
  ...providerHostCompatibility,
  providers: [{ localId: "fixture", driverKind: fixtureKind, driverOrder: 50 }],
  artifacts: {
    node: { entry, expose: "./provider" },
    web: { entry: "/federation/fixture/v1/mf-manifest.json", expose: "./provider" },
  },
  ...overrides,
});

describe("provider preparations", () => {
  const declaration: ProviderPreparationDeclaration = {
    localId: "prepare",
    version: "1",
    driverKinds: [FixtureDriver.driverKind],
    order: 10,
    configFields: ["model"],
    environmentNames: ["VISIBLE", "SECRET"],
  };
  const identity = {
    pluginId: "example/preparation",
    releaseId: "preparation-v1",
    hostApiVersion: "1",
  };
  const input = {
    instanceId: ProviderInstanceId.make("prepared_fixture"),
    enabled: true,
    displayName: undefined,
    config: FixtureDriver.defaultConfig(),
    environment: [
      { name: "VISIBLE", value: "original", sensitive: false },
      { name: "SECRET", value: "credential", sensitive: true },
      { name: "UNDECLARED", value: "private", sensitive: false },
    ],
  };
  const layer = Layer.mergeAll(
    TestProviderHost.layer(),
    SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  it.effect(
    "composes declared settings in order without exposing credentials or changing saved input",
    () =>
      Effect.gen(function* () {
        const received: Array<Parameters<typeof FixtureDriver.create>[0]> = [];
        const observed: string[] = [];
        let closed = 0;
        const driver = withProviderPreparations(
          {
            ...FixtureDriver,
            create: Effect.fn("FixtureDriver.recordPrepared")(function* (prepared) {
              received.push(prepared);
              const instance = yield* FixtureDriver.create(prepared);
              return {
                ...instance,
                snapshot: {
                  ...instance.snapshot,
                  streamChanges: Stream.fromEffect(instance.snapshot.getSnapshot),
                },
                snapshotForCwd: () => instance.snapshot.getSnapshot,
              };
            }),
          },
          [20, 10].map((order) => {
            const declared = { ...declaration, localId: `prepare-${order}`, order };
            return {
              ...identity,
              declaration: declared,
              implementation: {
                declaration: declared,
                prepare: Effect.fn("FixturePreparation.prepare")(function* (request) {
                  observed.push(String(request.config.model));
                  expect(request.environment).toEqual([
                    { name: "VISIBLE", value: order === 10 ? "original" : "prepared" },
                  ]);
                  yield* Effect.addFinalizer(() => Effect.sync(() => void (closed += 1)));
                  return {
                    config: { model: `${request.config.model}-${order}` },
                    environment: [{ name: "VISIBLE", value: "prepared", sensitive: false }],
                    continuationKey: `resources-${order}`,
                  };
                }),
              },
            };
          }),
        );
        const first = yield* driver.create(input).pipe(
          Effect.tap((instance) =>
            Effect.gen(function* () {
              const key = instance.continuationIdentity.continuationKey;
              expect((yield* instance.snapshot.getSnapshot).continuation?.groupKey).toBe(key);
              expect((yield* instance.snapshot.refresh).continuation?.groupKey).toBe(key);
              const snapshots = yield* Stream.runCollect(instance.snapshot.streamChanges);
              expect(snapshots.map((snapshot) => snapshot.continuation?.groupKey)).toEqual([key]);
              expect((yield* instance.snapshotForCwd!("/workspace")).continuation?.groupKey).toBe(
                key,
              );
            }),
          ),
          Effect.scoped,
        );
        const second = yield* driver.create(input).pipe(Effect.scoped);
        expect(observed).toEqual([
          "fixture-model",
          "fixture-model-10",
          "fixture-model",
          "fixture-model-10",
        ]);
        expect(closed).toBe(4);
        expect(received[0]?.config.model).toBe("fixture-model-10-20");
        expect(received[0]?.environment).toContainEqual(input.environment[1]);
        expect(input.config.model).toBe("fixture-model");
        expect(first.continuationIdentity).toEqual(second.continuationIdentity);
        expect(first.continuationIdentity.continuationKey).toMatch(/:preparation:[a-f0-9]{64}$/);
        expect(withProviderPreparations(FixtureDriver, [])).toBe(FixtureDriver);
        const changed = yield* driver
          .create({ ...input, config: { ...input.config, model: "changed" } })
          .pipe(Effect.scoped);
        expect(changed.continuationIdentity).not.toEqual(first.continuationIdentity);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each(["win32", "linux"] as const)(
    "protects sensitive environment aliases using %s name semantics",
    (platform) =>
      Effect.gen(function* () {
        const driver = withProviderPreparations(FixtureDriver, [
          {
            ...identity,
            declaration,
            implementation: {
              declaration,
              prepare: () =>
                Effect.succeed({
                  config: {},
                  environment: [{ name: "SECRET", value: "replacement", sensitive: false }],
                  continuationKey: "alias",
                }),
            },
          },
        ]);
        const result = yield* driver
          .create({
            ...input,
            environment: [{ name: "Secret", value: "credential", sensitive: true }],
          })
          .pipe(Effect.result);
        expect(result._tag).toBe(platform === "win32" ? "Failure" : "Success");
      }).pipe(
        Effect.scoped,
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, platform),
      ),
  );

  it.effect("replaces Windows environment aliases once and rejects duplicate aliases", () =>
    Effect.gen(function* () {
      const received: Array<Parameters<typeof FixtureDriver.create>[0]> = [];
      const prepare = (duplicate: boolean) =>
        withProviderPreparations(
          {
            ...FixtureDriver,
            create: (prepared) => {
              received.push(prepared);
              return FixtureDriver.create(prepared);
            },
          },
          [
            {
              ...identity,
              declaration,
              implementation: {
                declaration,
                prepare: (request) => {
                  expect(request.environment).toEqual([{ name: "Visible", value: "original" }]);
                  return Effect.succeed({
                    config: {},
                    environment: [
                      { name: "VISIBLE", value: "prepared", sensitive: false },
                      ...(duplicate
                        ? [{ name: "visible", value: "duplicate", sensitive: false }]
                        : []),
                    ],
                    continuationKey: "alias",
                  });
                },
              },
            },
          ],
        );
      const initial = {
        ...input,
        environment: [{ name: "Visible", value: "original", sensitive: false }],
      };
      yield* prepare(false).create(initial);
      expect(received[0]?.environment).toEqual([
        { name: "VISIBLE", value: "prepared", sensitive: false },
      ]);
      expect((yield* prepare(true).create(initial).pipe(Effect.result))._tag).toBe("Failure");
      expect(received).toHaveLength(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );

  it.effect("validates decoded transformed settings and leases the effective usage context", () =>
    Effect.gen(function* () {
      const settings = Schema.Struct({
        endpoint: Schema.String,
        model: Schema.NumberFromString,
        note: Schema.String,
      });
      const inputs = createPreparedProviderInputs(new Set([FixtureDriver.driverKind]));
      let preparedCount = 0;
      const driver = withProviderPreparations(
        {
          ...FixtureDriver,
          configSchema: settings,
          create: Effect.fn("FixtureDriver.transformed")(function* (prepared) {
            expect(prepared.config.model).toBe(42);
            return yield* FixtureDriver.create({
              ...prepared,
              config: { ...prepared.config, model: String(prepared.config.model) },
            });
          }),
        },
        [
          {
            ...identity,
            declaration,
            implementation: {
              declaration,
              prepare: (request) =>
                Effect.sync(() => {
                  preparedCount++;
                  expect(request.config.model).toBe(41);
                  return { config: { model: 42 }, environment: [], continuationKey: "decoded" };
                }),
            },
          },
        ],
        inputs,
      );
      yield* Effect.gen(function* () {
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: {
            [input.instanceId]: {
              ...input,
              driver: FixtureDriver.driverKind,
              config: { ...input.config, model: "41" },
            },
          },
        });
        expect(yield* registry.getInstance(input.instanceId)).toBeDefined();
        expect(inputs.get(FixtureDriver.driverKind, input.instanceId)?.config).toMatchObject({
          model: 42,
        });
        expect(inputs.fingerprint(FixtureDriver.driverKind, input.instanceId)).toMatch(
          /^[a-f0-9]{64}$/,
        );
        expect(preparedCount).toBe(1);
      }).pipe(Effect.scoped);
      expect(inputs.get(FixtureDriver.driverKind, input.instanceId)).toBeUndefined();
      expect(inputs.fingerprint(FixtureDriver.driverKind, input.instanceId)).toBeUndefined();
      expect(preparedCount).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each([
    { config: { endpoint: "undeclared" }, environment: [] },
    { config: {}, environment: [{ name: "SECRET", value: "replacement", sensitive: false }] },
  ])(
    "refuses an out-of-contract patch and closes acquired resources before publishing an unavailable instance",
    (patch) =>
      Effect.gen(function* () {
        let created = 0;
        let closed = 0;
        const driver = withProviderPreparations(
          {
            ...FixtureDriver,
            create: Effect.fn("FixtureDriver.recordCreate")(function* (prepared) {
              created += 1;
              return yield* FixtureDriver.create(prepared);
            }),
          },
          [
            {
              ...identity,
              declaration,
              implementation: {
                declaration,
                prepare: Effect.fn("FixturePreparation.invalid")(function* () {
                  yield* Effect.addFinalizer(() => Effect.sync(() => void (closed += 1)));
                  return { ...patch, continuationKey: "invalid" };
                }),
              },
            },
          ],
        );
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [input.instanceId]: { ...input, driver: FixtureDriver.driverKind } },
        });
        expect(yield* registry.getInstance(input.instanceId)).toBeUndefined();
        expect(yield* registry.listUnavailable).toHaveLength(1);
        expect(created).toBe(0);
        expect(closed).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("blocks a selected unavailable preparation while disabled instances stay passive", () =>
    Effect.gen(function* () {
      const driver = withProviderPreparations(FixtureDriver, [
        { ...identity, declaration, implementation: undefined },
      ]);
      expect((yield* driver.create(input).pipe(Effect.flip))._tag).toBe("ProviderDriverError");
      const disabled = yield* driver.create({ ...input, enabled: false });
      expect(disabled.enabled).toBe(false);
      expect(disabled.continuationIdentity.continuationKey).not.toContain(":preparation:");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

const selection = (...releases: ReadonlyArray<ProviderPluginRelease>): ProviderPluginSelection => ({
  format: 1,
  plugins: releases.map((selected) => ({ enabled: true, release: selected })),
});

const remote = (
  selected: ProviderPluginRelease,
  providers: ReadonlyArray<{
    readonly localId: string;
    readonly driverKind: ProviderDriverKind;
    readonly driver: unknown;
  }> = [{ localId: "fixture", driverKind: fixtureKind, driver: fixtureDriver }],
) => ({
  providerPlugin: {
    pluginId: selected.pluginId,
    releaseId: selected.releaseId,
    hostApiVersion: selected.hostApiVersion,
    target: "node",
    providers,
  },
});

describe("provider plugin loading", () => {
  it.effect(
    "adds a new provider through its declared contribution and preserves built-in order",
    () =>
      Effect.gen(function* () {
        const selected = release();
        const catalog = yield* loadProviderPlugins(selection(selected), () =>
          Promise.resolve(remote(selected)),
        );
        expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual([
          ...driverKinds,
          "fixtureProvider",
        ]);
        expect(catalog.drivers.at(-1)?.metadata.displayName).toBe("Fixture provider");
        expect(catalog.usageDrivers.map(({ driverKind }) => driverKind)).toEqual(usageKinds);
        expect(catalog.providerPlugins).toEqual([
          {
            pluginId: selected.pluginId,
            releaseId: selected.releaseId,
            hostApiVersion: selected.hostApiVersion,
            driverKinds: [fixtureKind],
            available: true,
          },
        ]);
        expect(catalog.owners).toContainEqual({
          pluginId: selected.pluginId,
          localId: "fixture",
          driverKind: fixtureKind,
          secretFields: [],
        });
      }),
  );

  it.effect.each<[string, string]>([
    ["127.0.0.1", "http://127.0.0.1:3111/fixture/v1/mf-manifest.json"],
    ["localhost", "http://localhost:3111/fixture/v1/mf-manifest.json"],
    ["[::1]", "http://[::1]:3111/fixture/v1/mf-manifest.json"],
  ])("loads a plain HTTP manifest from loopback at %s", ([, loopbackEntry]) =>
    Effect.gen(function* () {
      const selected = release({
        artifacts: {
          ...release().artifacts,
          node: { entry: loopbackEntry, expose: "./provider" },
        },
      });
      const catalog = yield* loadProviderPlugins(selection(selected), () =>
        Promise.resolve(remote(selected)),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toContain("fixtureProvider");
      expect(catalog.providerPlugins[0]?.available).toBe(true);
    }),
  );

  it.effect.each([
    ["provider API", release({ hostApiVersion: "0.0.0" })],
    ["Effect version", release({ effectVersion: "0.0.0" })],
    [
      "unsupported protocol",
      release({
        artifacts: {
          ...release().artifacts,
          node: { entry: "file:///provider.js", expose: "./provider" },
        },
      }),
    ],
    [
      "credential-bearing URL",
      release({
        artifacts: {
          ...release().artifacts,
          node: {
            entry: "https://user:password@example.test/mf-manifest.json",
            expose: "./provider",
          },
        },
      }),
    ],
    [
      "public HTTP manifest",
      release({
        artifacts: {
          ...release().artifacts,
          node: { entry: "http://plugins.example.test/mf-manifest.json", expose: "./provider" },
        },
      }),
    ],
    [
      "private-network HTTP manifest",
      release({
        artifacts: {
          ...release().artifacts,
          node: { entry: "http://192.168.1.20:3111/mf-manifest.json", expose: "./provider" },
        },
      }),
    ],
  ] as const)("rejects incompatible %s before executing the remote", ([, selected]) =>
    Effect.gen(function* () {
      let loaded = false;
      const catalog = yield* loadProviderPlugins(selection(selected), () => {
        loaded = true;
        return Promise.resolve(remote(selected));
      });
      expect(loaded).toBe(false);
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );

  it.effect.each([
    ["missing export", {}],
    [
      "wrong release",
      { providerPlugin: { ...remote(release()).providerPlugin, releaseId: "different-release" } },
    ],
    [
      "missing factory",
      remote(release(), [
        {
          localId: "fixture",
          driverKind: fixtureKind,
          driver: { ...fixtureDriver, create: undefined },
        },
      ]),
    ],
    [
      "invalid config schema",
      remote(release(), [
        {
          localId: "fixture",
          driverKind: fixtureKind,
          driver: { ...fixtureDriver, configSchema: {} },
        },
      ]),
    ],
    [
      "unsupported usage identity",
      remote(release(), [
        {
          localId: "fixture",
          driverKind: fixtureKind,
          driver: {
            ...fixtureDriver,
            usage: { ...CursorDriver.usage, provider: "other/provider/usage" },
          },
        },
      ]),
    ],
    [
      "nested owner's usage identity",
      remote(release(), [
        {
          localId: "fixture",
          driverKind: fixtureKind,
          driver: {
            ...fixtureDriver,
            usage: { ...CursorDriver.usage, provider: "example/provider/nested/usage" },
          },
        },
      ]),
    ],
  ] as const)("marks a %s remote unavailable and keeps other providers usable", ([, module]) =>
    Effect.gen(function* () {
      const catalog = yield* loadProviderPlugins(selection(release()), () =>
        Promise.resolve(module),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map(({ driverKind }) => driverKind)).toEqual(usageKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );

  it.effect("validates default configuration before publishing the contribution", () =>
    Effect.gen(function* () {
      const selected = release();
      const invalid = {
        ...fixtureDriver,
        configSchema: Schema.Struct({ requiredValue: Schema.String }),
        defaultConfig: () => ({ requiredValue: 42 }),
      };
      const catalog = yield* loadProviderPlugins(selection(selected), () =>
        Promise.resolve(
          remote(selected, [{ localId: "fixture", driverKind: fixtureKind, driver: invalid }]),
        ),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );

  it.effect("rejects duplicate ownership before any remote executes", () =>
    Effect.gen(function* () {
      let loaded = false;
      const outcome = yield* loadProviderPlugins(
        selection(release(), release({ pluginId: "other/provider" })),
        () => {
          loaded = true;
          return Promise.resolve(remote(release()));
        },
      ).pipe(Effect.result);
      expect(loaded).toBe(false);
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProviderPluginError", stage: "selection" },
      });
    }),
  );

  it.effect("reserves retained ownership before loading a different plugin", () =>
    Effect.gen(function* () {
      const retained: ReadonlyArray<ProviderOwnership> = [
        { pluginId: "example/provider", localId: "fixture", driverKind: fixtureKind },
      ];
      let loaded = false;
      const outcome = yield* loadProviderPlugins(
        selection(release({ pluginId: "other/provider" })),
        () => {
          loaded = true;
          return Promise.resolve(remote(release()));
        },
        retained,
      ).pipe(Effect.result);
      expect(loaded).toBe(false);
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProviderPluginError", stage: "selection" },
      });
    }),
  );

  it.effect.each([false, true])(
    "publishes the complete release only when all providers validate (valid=%s)",
    (valid) =>
      Effect.gen(function* () {
        const secondKind = ProviderDriverKind.make("secondFixture");
        const selected = release({
          providers: [
            { localId: "fixture", driverKind: fixtureKind, driverOrder: 50 },
            { localId: "second", driverKind: secondKind, driverOrder: 51 },
          ],
        });
        const catalog = yield* loadProviderPlugins(selection(selected), () =>
          Promise.resolve(
            remote(selected, [
              { localId: "fixture", driverKind: fixtureKind, driver: fixtureDriver },
              {
                localId: "second",
                driverKind: secondKind,
                driver: {
                  ...fixtureDriver,
                  driverKind: secondKind,
                  defaultConfig: valid ? fixtureDriver.defaultConfig : () => ({ binaryPath: 42 }),
                },
              },
            ]),
          ),
        );
        expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(
          valid ? [...driverKinds, "fixtureProvider", "secondFixture"] : driverKinds,
        );
        expect(catalog.providerPlugins[0]).toMatchObject({
          driverKinds: ["fixtureProvider", "secondFixture"],
          available: valid,
        });
      }),
  );

  it.effect("replaces a selected built-in at independent provider and usage orders", () =>
    Effect.gen(function* () {
      const replacement = {
        ...CursorDriver,
        metadata: { ...CursorDriver.metadata, displayName: "Federated Grok" },
      };
      const selected = release({
        pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
        providers: [
          { localId: "cursor", driverKind: CursorDriver.driverKind, driverOrder: 2, usageOrder: 6 },
        ],
      });
      const catalog = yield* loadProviderPlugins(selection(selected), () =>
        Promise.resolve(
          remote(selected, [
            { localId: "cursor", driverKind: CursorDriver.driverKind, driver: replacement },
          ]),
        ),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map(({ driverKind }) => driverKind)).toEqual(usageKinds);
      expect(catalog.drivers[2]?.metadata.displayName).toBe("Federated Grok");
      expect(catalog.usageDrivers[6]?.metadata.displayName).toBe("Federated Grok");
    }),
  );

  it.effect(
    "omits a disabled selected built-in and preserves every other provider and usage order",
    () =>
      Effect.gen(function* () {
        const selected = release({
          pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
          providers: [
            {
              localId: "cursor",
              driverKind: CursorDriver.driverKind,
              driverOrder: 3,
              usageOrder: 6,
            },
          ],
        });
        let loaded = false;
        const catalog = yield* loadProviderPlugins(
          { format: 1, plugins: [{ enabled: false, release: selected }] },
          () => {
            loaded = true;
            return Promise.resolve({});
          },
        );
        expect(loaded).toBe(false);
        expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(
          driverKinds.filter((kind) => kind !== "cursor"),
        );
        expect(catalog.usageDrivers.map(({ driverKind }) => driverKind)).toEqual(
          usageKinds.filter((kind) => kind !== "cursor"),
        );
        expect(catalog.providerPlugins[0]?.available).toBe(false);
      }),
  );

  it.effect("requires a usage reader when its release declares usage participation", () =>
    Effect.gen(function* () {
      const selected = release({
        providers: [
          { localId: "fixture", driverKind: fixtureKind, driverOrder: 50, usageOrder: 50 },
        ],
      });
      const { usage: _usage, ...withoutUsage } = fixtureDriver;
      const catalog = yield* loadProviderPlugins(selection(selected), () =>
        Promise.resolve(
          remote(selected, [{ localId: "fixture", driverKind: fixtureKind, driver: withoutUsage }]),
        ),
      );
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );

  it.effect("finishes startup without a stalled plugin at the deadline", () =>
    Effect.gen(function* () {
      const selected = release();
      const pending = Promise.withResolvers<unknown>();
      const loading = yield* loadProviderPlugins(selection(selected), () => pending.promise).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("10 seconds");
      const catalog = yield* Fiber.join(loading);
      expect(catalog.drivers.map(({ driverKind }) => driverKind)).toEqual(driverKinds);
      expect(catalog.providerPlugins[0]?.available).toBe(false);
    }),
  );
});

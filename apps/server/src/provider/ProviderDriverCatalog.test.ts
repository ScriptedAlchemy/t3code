import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind } from "@t3tools/contracts";
import { GrokDriver } from "@t3tools/provider-grok/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";

import { ProviderDriverCatalog, layer, layerFromRemote } from "./ProviderDriverCatalog.ts";

const entry = "https://plugins.example.test/grok/immutable-release/mf-manifest.json";

const driverKinds = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "fx",
  "opencode",
  "antigravity",
  "kiro",
  "pi",
  "muse",
  "acpRegistry",
];
const usageKinds = [
  "claudeAgent",
  "codex",
  "grok",
  "pi",
  "opencode",
  "muse",
  "antigravity",
  "cursor",
];

function expectWithoutGrok(catalog: typeof ProviderDriverCatalog.Service) {
  expect(catalog.drivers.map((driver) => driver.driverKind)).toEqual(
    driverKinds.filter((kind) => kind !== "grok"),
  );
  expect(catalog.usageDrivers.map((driver) => driver.driverKind)).toEqual(
    usageKinds.filter((kind) => kind !== "grok"),
  );
}

describe("ProviderDriverCatalog", () => {
  it.effect("keeps the built-in catalogs when federation is not configured", () =>
    Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(catalog.drivers.map((driver) => driver.driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map((driver) => driver.driverKind)).toEqual(usageKinds);
      expect(
        catalog.drivers.find((driver) => driver.driverKind === "grok")?.metadata.displayName,
      ).toBe("Grok");
    }).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-default-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );

  it.effect("replaces the driver and usage reader at their independently ordered slots", () => {
    const remote = {
      ...GrokDriver,
      metadata: { ...GrokDriver.metadata, displayName: "Remote Grok" },
    };
    return Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(catalog.drivers.map((driver) => driver.driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map((driver) => driver.driverKind)).toEqual(usageKinds);
      for (const drivers of [catalog.drivers, catalog.usageDrivers]) {
        expect(drivers.find((driver) => driver.driverKind === "grok")?.metadata.displayName).toBe(
          "Remote Grok",
        );
      }
    }).pipe(
      Effect.provide(
        layerFromRemote(entry, (requestedEntry) => {
          expect(requestedEntry).toBe(entry);
          return Promise.resolve({ GrokDriver: remote });
        }),
      ),
    );
  });

  it.effect(
    "omits Grok from both catalogs on load failure while retaining every other driver",
    () =>
      Effect.gen(function* () {
        const catalog = yield* ProviderDriverCatalog;
        expectWithoutGrok(catalog);
      }).pipe(
        Effect.provide(
          layerFromRemote(entry, () => Promise.reject(new Error("Remote unavailable"))),
        ),
      ),
  );

  it.effect.each([
    ["missing export", {}],
    ["null module", null],
    [
      "another driver's identifier",
      { GrokDriver: { ...GrokDriver, driverKind: ProviderDriverKind.make("codex") } },
    ],
    ["missing factory", { GrokDriver: { ...GrokDriver, create: undefined } }],
    ["invalid schema", { GrokDriver: { ...GrokDriver, configSchema: {} } }],
    ["missing usage reader", { GrokDriver: { ...GrokDriver, usage: undefined } }],
    [
      "invalid defaults",
      { GrokDriver: { ...GrokDriver, defaultConfig: () => ({ binaryPath: 42 }) } },
    ],
  ] as const)("rejects %s without restoring the bundled driver", ([, remote]) =>
    Effect.gen(function* () {
      expectWithoutGrok(yield* ProviderDriverCatalog);
    }).pipe(Effect.provide(layerFromRemote(entry, () => Promise.resolve(remote)))),
  );

  it.effect.each([
    "file:///unconfigured/provider.js",
    "https://user:secret@plugins.example.test/mf-manifest.json",
    "https://plugins.example.test/mf-manifest.json#fragment",
  ])("rejects invalid entry %s before executing its loader", (invalidEntry) => {
    let loaded = false;
    return Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(loaded).toBe(false);
      expectWithoutGrok(catalog);
    }).pipe(
      Effect.provide(
        layerFromRemote(invalidEntry, () => {
          loaded = true;
          return Promise.resolve({ GrokDriver });
        }),
      ),
    );
  });

  it.effect("finishes startup without Grok when its remote stalls", () =>
    Effect.gen(function* () {
      const remote = Promise.withResolvers<unknown>();
      const loading = yield* ProviderDriverCatalog.pipe(
        Effect.provide(layerFromRemote(entry, () => remote.promise)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("10 seconds");
      expectWithoutGrok(yield* Fiber.join(loading));
    }),
  );
});

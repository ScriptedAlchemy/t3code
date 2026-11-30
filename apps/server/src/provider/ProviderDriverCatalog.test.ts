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

import {
  ProviderDriverCatalog,
  layer,
  layerFromRemote,
  replaceGrokDriver,
} from "./ProviderDriverCatalog.ts";

const entry = "https://plugins.example.test/grok/immutable-release/mf-manifest.json";

describe("ProviderDriverCatalog", () => {
  it.effect("keeps the built-in catalogs when federation is not configured", () =>
    Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      const builtIn = ProviderDriverCatalog.defaultValue();
      expect(catalog.drivers).toBe(builtIn.drivers);
      expect(catalog.usageDrivers).toBe(builtIn.usageDrivers);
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
      const builtIn = ProviderDriverCatalog.defaultValue();
      for (const key of ["drivers", "usageDrivers"] as const) {
        expect(catalog[key].map((driver) => driver.driverKind)).toEqual(
          builtIn[key].map((driver) => driver.driverKind),
        );
        for (const [index, driver] of catalog[key].entries()) {
          expect(driver).toBe(driver.driverKind === "grok" ? remote : builtIn[key][index]);
        }
      }
      expect(catalog.drivers.indexOf(remote)).not.toBe(catalog.usageDrivers.indexOf(remote));
    }).pipe(Effect.provide(layerFromRemote(entry, () => Promise.resolve({ GrokDriver: remote }))));
  });

  it.effect(
    "omits Grok from both catalogs on load failure while retaining every other driver",
    () =>
      Effect.gen(function* () {
        const catalog = yield* ProviderDriverCatalog;
        const builtIn = ProviderDriverCatalog.defaultValue();
        for (const key of ["drivers", "usageDrivers"] as const) {
          expect(catalog[key]).toEqual(
            builtIn[key].filter((driver) => driver.driverKind !== "grok"),
          );
        }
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
      const catalog = yield* ProviderDriverCatalog;
      expect(catalog.drivers.some((driver) => driver.driverKind === "grok")).toBe(false);
      expect(catalog.usageDrivers.some((driver) => driver.driverKind === "grok")).toBe(false);
      expect(catalog.drivers.length).toBe(ProviderDriverCatalog.defaultValue().drivers.length - 1);
    }).pipe(Effect.provide(layerFromRemote(entry, () => Promise.resolve(remote)))),
  );

  it.each(["drivers", "usageDrivers"] as const)("rejects duplicate IDs in %s", (key) => {
    const catalog = ProviderDriverCatalog.defaultValue();
    expect(() =>
      replaceGrokDriver({ ...catalog, [key]: [...catalog[key], GrokDriver] }, GrokDriver),
    ).toThrow("Duplicate provider driver identifier");
  });

  it.effect.each([
    "file:///unconfigured/provider.js",
    "https://user:secret@plugins.example.test/mf-manifest.json",
    "https://plugins.example.test/mf-manifest.json#fragment",
  ])("rejects invalid entry %s before executing its loader", (invalidEntry) => {
    let loaded = false;
    return Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(loaded).toBe(false);
      expect(catalog.drivers.some((driver) => driver.driverKind === "grok")).toBe(false);
    }).pipe(
      Effect.provide(
        layerFromRemote(invalidEntry, () => {
          loaded = true;
          return Promise.resolve({ GrokDriver });
        }),
      ),
    );
  });

  it.effect("finishes startup when a remote stalls and never publishes its late result", () =>
    Effect.gen(function* () {
      const remote = Promise.withResolvers<unknown>();
      const loading = yield* ProviderDriverCatalog.pipe(
        Effect.provide(layerFromRemote(entry, () => remote.promise)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("10 seconds");
      const catalog = yield* Fiber.join(loading);
      expect(catalog.drivers.some((driver) => driver.driverKind === "grok")).toBe(false);
      remote.resolve({ GrokDriver });
      yield* Effect.promise(() => remote.promise);
      expect(catalog.drivers.some((driver) => driver.driverKind === "grok")).toBe(false);
    }),
  );
});

import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import { CursorDriver } from "@t3tools/provider-cursor/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { ProviderDriverCatalog, layer, layerFromRemote } from "./ProviderDriverCatalog.ts";

const entry = "https://plugins.example.test/grok/immutable-release/mf-manifest.json";

const driverKinds = [
  "codex",
  "claudeAgent",
  "cursor",
  "fx",
  "opencode",
  "antigravity",
  "kiro",
  "pi",
  "muse",
  "acpRegistry",
];
const usageKinds = ["claudeAgent", "codex", "pi", "opencode", "muse", "antigravity", "cursor"];

function expectWithoutGrok(catalog: typeof ProviderDriverCatalog.Service) {
  expect(catalog.drivers.map((driver) => driver.driverKind)).toEqual(
    driverKinds.filter((kind) => kind !== "cursor"),
  );
  expect(catalog.usageDrivers.map((driver) => driver.driverKind)).toEqual(
    usageKinds.filter((kind) => kind !== "cursor"),
  );
}

describe("ProviderDriverCatalog", () => {
  it.effect("keeps the built-in catalogs when federation is not configured", () =>
    Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(catalog.drivers.map((driver) => driver.driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map((driver) => driver.driverKind)).toEqual(usageKinds);
      expect(
        catalog.drivers.find((driver) => driver.driverKind === "cursor")?.metadata.displayName,
      ).toBe("Grok Build");
    }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Environment, {})),
  );

  it.effect("replaces the driver and usage reader at their independently ordered slots", () => {
    const remote = {
      ...CursorDriver,
      metadata: { ...CursorDriver.metadata, displayName: "Remote Grok" },
    };
    return Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(catalog.drivers.map((driver) => driver.driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map((driver) => driver.driverKind)).toEqual(usageKinds);
      for (const drivers of [catalog.drivers, catalog.usageDrivers]) {
        expect(drivers.find((driver) => driver.driverKind === "cursor")?.metadata.displayName).toBe(
          "Remote Grok",
        );
      }
    }).pipe(
      Effect.provide(
        layerFromRemote(entry, (requestedEntry) => {
          expect(requestedEntry).toBe(entry);
          return Promise.resolve({ CursorDriver: remote });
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
      { CursorDriver: { ...CursorDriver, driverKind: ProviderDriverKind.make("codex") } },
    ],
    ["missing factory", { CursorDriver: { ...CursorDriver, create: undefined } }],
    ["invalid schema", { CursorDriver: { ...CursorDriver, configSchema: {} } }],
    ["missing usage reader", { CursorDriver: { ...CursorDriver, usage: undefined } }],
    [
      "invalid defaults",
      { CursorDriver: { ...CursorDriver, defaultConfig: () => ({ enabled: 42 }) } },
    ],
  ] as const)("rejects %s without restoring the bundled driver", ([, remote]) =>
    Effect.gen(function* () {
      expectWithoutGrok(yield* ProviderDriverCatalog);
    }).pipe(Effect.provide(layerFromRemote(entry, () => Promise.resolve(remote)))),
  );

  it.effect.each<[string, string]>([
    ["a file URL", "file:///unconfigured/provider.js"],
    ["a public HTTP manifest", "http://plugins.example.test/grok/mf-manifest.json"],
    ["a private-network HTTP manifest", "http://192.168.1.20:3111/grok/mf-manifest.json"],
    ["a credentialed HTTPS manifest", "https://user:secret@plugins.example.test/mf-manifest.json"],
  ])("rejects %s before executing its loader", ([, remoteEntry]) => {
    let loaded = false;
    return Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(loaded).toBe(false);
      expectWithoutGrok(catalog);
    }).pipe(
      Effect.provide(
        layerFromRemote(remoteEntry, () => {
          loaded = true;
          return Promise.resolve({ CursorDriver });
        }),
      ),
    );
  });

  it.effect.each<[string, string]>([
    ["127.0.0.1", "http://127.0.0.1:3111/grok/mf-manifest.json"],
    ["localhost", "http://localhost:3111/grok/mf-manifest.json"],
    ["[::1]", "http://[::1]:3111/grok/mf-manifest.json"],
  ])("loads a plain HTTP manifest from loopback at %s", ([, remoteEntry]) =>
    Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(
        catalog.drivers.find((driver) => driver.driverKind === "cursor")?.metadata.displayName,
      ).toBe("Remote Grok");
    }).pipe(
      Effect.provide(
        layerFromRemote(remoteEntry, () =>
          Promise.resolve({
            CursorDriver: {
              ...CursorDriver,
              metadata: { ...CursorDriver.metadata, displayName: "Remote Grok" },
            },
          }),
        ),
      ),
    ),
  );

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

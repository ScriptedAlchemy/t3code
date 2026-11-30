import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  BUILT_IN_PROVIDER_PLUGIN_ID,
  PROVIDER_PLUGIN_API_VERSION,
  decodeProviderPluginSelection,
  planProviderOwnership,
  validateProviderPluginIdentity,
  validateProviderReleaseCompatibility,
  type ProviderOwnership,
  type ProviderPluginRelease,
  type ProviderPluginSelection,
} from "./release.ts";

const fixtureDriver = ProviderDriverKind.make("fixtureProvider");
const grokDriver = ProviderDriverKind.make("grok");

const release = (overrides: Partial<ProviderPluginRelease> = {}): ProviderPluginRelease => ({
  format: 1,
  pluginId: "example/provider",
  releaseId: "fixture-v1",
  hostApiVersion: PROVIDER_PLUGIN_API_VERSION,
  effectVersion: "4.1.6",
  providers: [{ localId: "fixture", driverKind: fixtureDriver, driverOrder: 20 }],
  artifacts: {
    node: { entry: "http://127.0.0.1:3101/mf-manifest.json", expose: "./provider" },
    web: { entry: "/federation/fixture/mf-manifest.json", expose: "./provider" },
  },
  ...overrides,
});

const selection = (releases: ReadonlyArray<ProviderPluginRelease>): ProviderPluginSelection => ({
  format: 1,
  plugins: releases.map((selected) => ({ enabled: true, release: selected })),
});

describe("provider release selection", () => {
  it("decodes a new provider and retains disabled release reservations", () => {
    const input = {
      format: 1,
      plugins: [{ enabled: false, release: release() }],
    };
    expect(decodeProviderPluginSelection(input)).toEqual(input);
    expect(planProviderOwnership(decodeProviderPluginSelection(input), [], [grokDriver])).toEqual([
      { pluginId: BUILT_IN_PROVIDER_PLUGIN_ID, localId: "grok", driverKind: grokDriver },
      { pluginId: "example/provider", localId: "fixture", driverKind: fixtureDriver },
    ]);
  });

  it.each([
    { ...release(), format: 2 },
    { ...release(), pluginId: " example/provider" },
    { ...release(), pluginId: "../provider" },
    { ...release(), releaseId: "" },
    { ...release(), providers: [] },
    {
      ...release(),
      providers: [{ localId: "fixture", driverKind: "example/provider", driverOrder: 1 }],
    },
    {
      ...release(),
      providers: [{ localId: "fixture", driverKind: "fixtureProvider", driverOrder: Infinity }],
    },
    { ...release(), artifacts: { node: release().artifacts.node } },
  ])("rejects malformed release metadata before loading", (invalidRelease) => {
    expect(() =>
      decodeProviderPluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: invalidRelease }],
      }),
    ).toThrow();
  });

  it("requires exact provider API and Effect compatibility", () => {
    const host = { hostApiVersion: PROVIDER_PLUGIN_API_VERSION, effectVersion: "4.1.6" };
    expect(() => validateProviderReleaseCompatibility(release(), host)).not.toThrow();
    for (const hostApiVersion of ["0.0.0", "2", "^1"]) {
      expect(() => validateProviderReleaseCompatibility(release({ hostApiVersion }), host)).toThrow(
        "provider API version",
      );
    }
    for (const effectVersion of ["4.1.5", "4.2.0", "^4.1.6"]) {
      expect(() => validateProviderReleaseCompatibility(release({ effectVersion }), host)).toThrow(
        "Effect version",
      );
    }
  });
});

describe("provider ownership", () => {
  it("permits an explicitly selected built-in replacement and preserves its stored ID", () => {
    const replacement = release({
      pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
      providers: [{ localId: "grok", driverKind: grokDriver, driverOrder: 3, usageOrder: 2 }],
    });
    expect(planProviderOwnership(selection([replacement]), [], [grokDriver])).toEqual([
      { pluginId: BUILT_IN_PROVIDER_PLUGIN_ID, localId: "grok", driverKind: grokDriver },
    ]);
  });

  it("rejects claims to built-in IDs and spoofed built-in local identities", () => {
    expect(() =>
      planProviderOwnership(
        selection([
          release({ providers: [{ localId: "fixture", driverKind: grokDriver, driverOrder: 1 }] }),
        ]),
        [],
        [grokDriver],
      ),
    ).toThrow("already owned");
    for (const invalid of [
      release({ pluginId: BUILT_IN_PROVIDER_PLUGIN_ID }),
      release({
        pluginId: BUILT_IN_PROVIDER_PLUGIN_ID,
        providers: [{ localId: "alias", driverKind: grokDriver, driverOrder: 1 }],
      }),
    ]) {
      expect(() => planProviderOwnership(selection([invalid]), [], [grokDriver])).toThrow(
        "reserved",
      );
    }
  });

  it("rejects duplicate selected releases, local IDs and driver IDs", () => {
    expect(() =>
      planProviderOwnership(selection([release(), release({ releaseId: "fixture-v2" })]), [], []),
    ).toThrow("more than one selected release");
    for (const second of [
      { localId: "fixture", driverKind: ProviderDriverKind.make("anotherDriver"), driverOrder: 21 },
      { localId: "other", driverKind: fixtureDriver, driverOrder: 21 },
    ]) {
      expect(() =>
        planProviderOwnership(
          selection([
            release({
              providers: [
                { localId: "fixture", driverKind: fixtureDriver, driverOrder: 20 },
                second,
              ],
            }),
          ]),
          [],
          [],
        ),
      ).toThrow("more than once");
    }
  });

  it("retains disabled and removed owners across restart and rejects account reassignment", () => {
    const disabled: ProviderPluginSelection = {
      format: 1,
      plugins: [{ enabled: false, release: release() }],
    };
    const retained = planProviderOwnership(disabled, [], [grokDriver]);
    const afterRemoval = planProviderOwnership(selection([]), retained, [grokDriver]);
    expect(afterRemoval).toEqual(retained);
    expect(planProviderOwnership(selection([release()]), afterRemoval, [grokDriver])).toEqual(
      retained,
    );
    expect(() =>
      planProviderOwnership(selection([release({ pluginId: "other/provider" })]), afterRemoval, [
        grokDriver,
      ]),
    ).toThrow("already owned");
    expect(() =>
      planProviderOwnership(
        selection([
          release({
            providers: [
              {
                localId: "fixture",
                driverKind: ProviderDriverKind.make("differentDriver"),
                driverOrder: 20,
              },
            ],
          }),
        ]),
        afterRemoval,
        [grokDriver],
      ),
    ).toThrow("cannot change its driver ID");
  });

  it("reserves disabled releases before any other plugin can claim their driver", () => {
    const conflicting: ProviderPluginSelection = {
      format: 1,
      plugins: [
        { enabled: false, release: release() },
        { enabled: true, release: release({ pluginId: "other/provider" }) },
      ],
    };
    expect(() => planProviderOwnership(conflicting, [], [])).toThrow("already owned");
  });

  it("rejects a corrupt retained owner ledger and duplicate built-ins", () => {
    const owner: ProviderOwnership = {
      pluginId: "example/provider",
      localId: "fixture",
      driverKind: fixtureDriver,
    };
    expect(() => planProviderOwnership(selection([]), [owner, owner], [])).toThrow("duplicated");
    expect(() =>
      planProviderOwnership(selection([]), [owner, { ...owner, pluginId: "other/provider" }], []),
    ).toThrow("already owned");
    expect(() => planProviderOwnership(selection([]), [], [grokDriver, grokDriver])).toThrow(
      "more than once",
    );
  });
});

describe("provider module identity", () => {
  const nodeModule = () => ({
    providerPlugin: {
      pluginId: "example/provider",
      releaseId: "fixture-v1",
      hostApiVersion: PROVIDER_PLUGIN_API_VERSION,
      target: "node",
      providers: [
        { localId: "fixture", driverKind: fixtureDriver, driver: { driverKind: fixtureDriver } },
      ],
    },
  });

  it("matches node and web contributions to the selected release without replacing exports", () => {
    const node = nodeModule();
    const driver = node.providerPlugin.providers[0]?.driver;
    expect(() => validateProviderPluginIdentity(node, release(), "node")).not.toThrow();
    expect(node.providerPlugin.providers[0]?.driver).toBe(driver);
    const web = {
      providerPlugin: {
        ...node.providerPlugin,
        target: "web",
        providers: [
          { localId: "fixture", driverKind: fixtureDriver, client: { driverKind: fixtureDriver } },
        ],
      },
    };
    expect(() => validateProviderPluginIdentity(web, release(), "web")).not.toThrow();
  });

  it("rejects another release, owner, API or target", () => {
    for (const changed of [
      { pluginId: "other/provider" },
      { releaseId: "fixture-v2" },
      { hostApiVersion: "2" },
      { target: "web" },
    ]) {
      const remote = { providerPlugin: { ...nodeModule().providerPlugin, ...changed } };
      expect(() => validateProviderPluginIdentity(remote, release(), "node")).toThrow(
        "different release or target",
      );
    }
  });

  it("rejects missing, extra and undeclared providers and a mismatched implementation", () => {
    for (const providers of [
      [],
      [{ localId: "undeclared", driverKind: fixtureDriver, driver: { driverKind: fixtureDriver } }],
      [{ localId: "fixture", driverKind: fixtureDriver, driver: { driverKind: grokDriver } }],
      [{ localId: "fixture", driverKind: fixtureDriver, client: { driverKind: fixtureDriver } }],
      [...nodeModule().providerPlugin.providers, ...nodeModule().providerPlugin.providers],
    ]) {
      const remote = { providerPlugin: { ...nodeModule().providerPlugin, providers } };
      expect(() => validateProviderPluginIdentity(remote, release(), "node")).toThrow();
    }
  });
});

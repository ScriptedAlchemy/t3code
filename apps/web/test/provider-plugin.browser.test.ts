import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import { getProviderPluginClients } from "@t3tools/client-runtime/provider-plugins";
import { ProviderDriverKind } from "@t3tools/contracts";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { initializeFederatedProviderClients } from "../src/federation/providerClients";
import { createTestFederationHost } from "./federationHost";

const FixtureSettings = Schema.Struct({
  endpoint: Schema.String,
  model: Schema.String,
  note: Schema.String,
});

it("loads, upgrades and restores an independently built provider through the browser adapter", async () => {
  // Vitest has no Rsbuild compilation to install the host share scope.
  createTestFederationHost();
  const original = providerClients;
  const plugins = getProviderPluginClients();
  const driver = ProviderDriverKind.make("federationFixture");
  expect(original.get(driver)).toBeUndefined();
  try {
    // Each phase starts with the built-in client catalog, just as a restarted browser does.
    for (const releaseId of ["fixture-v1", "fixture-v2", "fixture-v1"]) {
      initializeProviderClients(original.definitions, plugins);
      const expose = releaseId === "fixture-v1" ? "./provider" : "./provider-v2";
      await initializeFederatedProviderClients({
        format: 1,
        plugins: [
          {
            enabled: true,
            release: {
              format: 1,
              pluginId: "t3/reference-provider",
              releaseId,
              ...providerHostCompatibility,
              providers: [{ localId: "fixture", driverKind: driver, driverOrder: 100 }],
              artifacts: {
                node: { entry: "http://127.0.0.1:3102/mf-manifest.json", expose },
                web: { entry: "/federation/fixture/mf-manifest.json", expose },
              },
            },
          },
        ],
      });
      const remote = providerClients.get(driver);
      expect(remote?.label).toBe("Federation fixture");
      expect(providerClients.definitions.slice(0, original.definitions.length)).toEqual(
        original.definitions,
      );
      const settings = remote!.settingsSchema as typeof FixtureSettings;
      expect(Schema.decodeUnknownSync(settings)({})).toEqual({
        endpoint: "fixture://reference",
        model: "fixture-model",
        note: "",
      });
      const saved = {
        endpoint: "fixture://saved-endpoint",
        model: "saved-model",
        note: "Keep across rollback",
      };
      expect(Schema.decodeSync(settings)(saved)).toEqual(saved);
      expect(Object.keys(settings.fields)).toEqual(["endpoint", "model", "note"]);
      expect(getProviderPluginClients()).toMatchObject([
        {
          pluginId: "t3/reference-provider",
          releaseId,
          driverKinds: ["federationFixture"],
          available: true,
        },
      ]);
    }
  } finally {
    initializeProviderClients(original.definitions, plugins);
  }
});

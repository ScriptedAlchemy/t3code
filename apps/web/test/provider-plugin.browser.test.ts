import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import { getProviderPluginClients } from "@t3tools/client-runtime/provider-plugins";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as Schema from "effect/Schema";
import { expect, it } from "@rstest/core";

import { initializeFederatedProviderClients } from "../src/federation/providerClients";
import { createTestFederationHost } from "./federationHost";

const FixtureSettings = Schema.Struct({
  endpoint: Schema.String,
  model: Schema.String,
  note: Schema.String,
});

it("retains provider settings through an upgrade and rollback", async () => {
  // The test build does not install the host share scope.
  createTestFederationHost();
  const original = providerClients;
  const plugins = getProviderPluginClients();
  const driver = ProviderDriverKind.make("federationFixture");
  expect(original.get(driver)).toBeUndefined();
  const saved = {
    endpoint: "fixture://saved-endpoint",
    model: "saved-model",
    note: "Keep this account across plugin restarts.",
  };
  let persisted = JSON.stringify(saved);
  try {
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
      const codec = Schema.fromJsonString(settings);
      const restored = Schema.decodeSync(codec)(persisted);
      expect(restored, releaseId).toEqual(saved);
      persisted = Schema.encodeSync(codec)(restored);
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

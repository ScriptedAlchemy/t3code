import { expect, it } from "vite-plus/test";
import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import { ProviderDriverKind } from "@t3tools/contracts";
import type { grokClient } from "@t3tools/provider-grok/client";
import * as Schema from "effect/Schema";

import { initializeFederatedGrokClient } from "../src/federation/grokClient";

it("loads the built browser remote and uses its settings with the host Schema runtime", async () => {
  const original = providerClients;
  const grok = ProviderDriverKind.make("grok");
  initializeProviderClients(
    original.definitions.map((definition) =>
      definition.driverKind === grok
        ? { ...definition, label: "Bundled Grok fixture" }
        : definition,
    ),
  );
  try {
    await initializeFederatedGrokClient("/federation/grok/mf-manifest.json");

    const remote = providerClients.get(grok);
    expect(remote?.label).toBe("Grok");
    expect(providerClients.definitions.map(({ driverKind }) => driverKind)).toEqual(
      original.definitions.map(({ driverKind }) => driverKind),
    );
    for (const definition of original.definitions) {
      if (definition.driverKind !== grok) {
        expect(providerClients.get(definition.driverKind)?.label).toBe(definition.label);
      }
    }

    const settings = remote!.settingsSchema as typeof grokClient.settingsSchema;
    expect(Schema.decodeSync(settings)({})).toEqual({
      enabled: false,
      binaryPath: "grok",
      customModels: [],
    });
    expect(Schema.resolveAnnotations(settings)?.providerSettingsFormSchema?.order).toEqual([
      "binaryPath",
    ]);
  } finally {
    initializeProviderClients(original.definitions);
  }
});

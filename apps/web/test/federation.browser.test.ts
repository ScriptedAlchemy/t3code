import { expect, it } from "vite-plus/test";
import { createInstance } from "@module-federation/runtime";
import { grokClientShares } from "@t3tools/provider-cursor/federation/clientShares";
import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import { ProviderDriverKind } from "@t3tools/contracts";
import type { cursorClient } from "@t3tools/provider-cursor/client";
import * as Schema from "effect/Schema";

import { initializeFederatedGrokClient } from "../src/federation/grokClient";

it("loads the built browser remote and uses its settings with the host Schema runtime", async () => {
  // Vitest has no Rsbuild compilation to install the host share scope.
  createInstance({
    name: "t3_web_host",
    remotes: [],
    shared: grokClientShares,
    shareStrategy: "loaded-first",
  });
  const original = providerClients;
  const grok = ProviderDriverKind.make("cursor");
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
    expect(remote?.label).toBe("Grok Build");
    expect(providerClients.definitions.map(({ driverKind }) => driverKind)).toEqual(
      original.definitions.map(({ driverKind }) => driverKind),
    );
    for (const definition of original.definitions) {
      if (definition.driverKind !== grok) {
        expect(providerClients.get(definition.driverKind)?.label).toBe(definition.label);
      }
    }

    const settings = remote!.settingsSchema as typeof cursorClient.settingsSchema;
    expect(Schema.decodeSync(settings)({})).toEqual({
      enabled: false,
      customModels: [],
    });
    expect(Schema.resolveAnnotations(settings)?.providerSettingsFormSchema?.order).toEqual([]);
  } finally {
    initializeProviderClients(original.definitions);
  }
});

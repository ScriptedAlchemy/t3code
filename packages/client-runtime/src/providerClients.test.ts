import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

describe("provider client startup catalog", () => {
  it("publishes one consistent registry and preserves it when duplicate definitions are rejected", async () => {
    vi.resetModules();
    const clients = await import("./providerClients.ts");
    const original = clients.providerClients;
    const grok = original.get(ProviderDriverKind.make("grok"))!;
    const remote = { ...grok, label: "Federated Grok", modelFamilies: ["Claude "] };
    const definitions = original.definitions.map((definition) =>
      definition === grok ? remote : definition,
    );

    clients.initializeProviderClients(definitions);

    expect(clients.providerClients.definitions).toEqual(definitions);
    expect(clients.getProviderClient("grok")).toBe(remote);
    expect(
      clients.resolveModelShortName({ name: "Claude 1 Pro" }, ProviderDriverKind.make("grok")),
    ).toBe("1 Pro");
    const initialized = clients.providerClients;
    expect(() => clients.initializeProviderClients([...definitions, remote])).toThrow(
      "Provider driver 'grok' is defined more than once.",
    );
    expect(clients.providerClients).toBe(initialized);
    expect(clients.getProviderClient("grok")).toBe(remote);
  });
});

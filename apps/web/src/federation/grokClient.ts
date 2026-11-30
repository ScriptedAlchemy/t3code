import { createInstance } from "@module-federation/runtime";
import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import { providerClientShares } from "./shares";
import { isProviderClientDefinition } from "./clientDefinition";

export async function initializeFederatedGrokClient(entry: string) {
  const definitions = providerClients.definitions;
  let replacement: ProviderClientDefinition | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const pageUrl = new URL(window.location.href);
    const remoteUrl = new URL(entry, pageUrl);
    const sameDesktopOrigin =
      (pageUrl.protocol === "t3code:" || pageUrl.protocol === "t3code-dev:") &&
      remoteUrl.protocol === pageUrl.protocol &&
      remoteUrl.host === pageUrl.host;
    if (
      (remoteUrl.protocol !== "http:" && remoteUrl.protocol !== "https:" && !sameDesktopOrigin) ||
      remoteUrl.username !== "" ||
      remoteUrl.password !== ""
    ) {
      throw new Error(
        "The Grok remote must use HTTP, HTTPS, or the desktop application origin without credentials.",
      );
    }
    const federation = createInstance({
      name: "t3_web_provider_pilot",
      remotes: [{ name: "t3_grok_web", entry: remoteUrl.href }],
      shared: providerClientShares,
      shareStrategy: "loaded-first",
    });
    const remote = await Promise.race([
      federation.loadRemote<{ readonly grokClient: ProviderClientDefinition }>(
        "t3_grok_web/provider",
      ),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Grok client loading timed out.")), 10_000);
      }),
    ]);
    const definition = remote?.grokClient;
    if (
      !isProviderClientDefinition(definition) ||
      definition.driverKind !== "grok" ||
      definition.label.trim() === ""
    ) {
      throw new Error("The Grok remote did not export a valid grokClient definition.");
    }
    replacement = definition;
  } catch (error) {
    console.error("Federated Grok client is unavailable; continuing without Grok.", error);
  } finally {
    clearTimeout(timeout);
  }

  // A timed-out load may finish later, but only this awaited startup path publishes the catalog.
  initializeProviderClients(
    definitions.flatMap((definition) =>
      definition.driverKind === "grok" ? (replacement ? [replacement] : []) : [definition],
    ),
  );
}

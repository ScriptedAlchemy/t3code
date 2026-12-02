import { describe, expect, it, vi } from "vite-plus/test";

import { loadNodePluginArtifact } from "./nodeArtifact.ts";

interface Resolution {
  remote: { name: string; alias?: string };
  remoteInfo: { name: string; alias?: string; entry: string; entryGlobalName?: string };
  remoteSnapshot?: object;
}

interface RuntimeOptions {
  readonly name: string;
  readonly remotes: ReadonlyArray<{ readonly name: string; readonly entry: string }>;
  readonly plugins: ReadonlyArray<{ readonly afterResolve: (args: Resolution) => Resolution }>;
}

const runtime = vi.hoisted(() => ({
  createInstance: vi.fn<(options: RuntimeOptions) => object>(),
}));
vi.mock("@module-federation/runtime", () => ({ createInstance: runtime.createInstance }));

function resolveArtifact(compiledName: string | undefined, resolvedEntry: string) {
  const loadRequests: string[] = [];
  runtime.createInstance.mockReset();
  runtime.createInstance.mockImplementation((options) => ({
    loadRemote: async (request: string) => {
      const resolution: Resolution = {
        remote: { name: options.remotes[0]!.name },
        remoteInfo: {
          name: options.remotes[0]!.name,
          entry: resolvedEntry,
          ...(compiledName === undefined ? {} : { entryGlobalName: compiledName }),
        },
        remoteSnapshot: {},
      };
      options.plugins[0]!.afterResolve(resolution);
      const [lookup, expose] = request.split("/");
      if (lookup !== (resolution.remoteInfo.alias ?? resolution.remoteInfo.name)) {
        throw new Error("Remote request does not match the registered alias.");
      }
      loadRequests.push(lookup);
      return { expose, container: resolution.remoteInfo.name };
    },
  }));
  return loadRequests;
}

const artifact = { entry: "https://plugins.example.test/mf-manifest.json", expose: "./feature" };

describe("shared Node artifact loading", () => {
  it("reserves a compiled container across provider and feature runtime instances", async () => {
    resolveArtifact("shared_family_container", "https://plugins.example.test/remoteEntry.js");
    await loadNodePluginArtifact(
      {
        pluginId: "test/provider",
        releaseId: "v1",
        artifact: { ...artifact, expose: "./provider" },
      },
      {},
    );
    await expect(
      loadNodePluginArtifact({ pluginId: "test/feature", releaseId: "v1", artifact }, {}),
    ).rejects.toThrow();

    resolveArtifact("shared_family_container", "https://plugins.example.test/changed.js");
    await expect(
      loadNodePluginArtifact({ pluginId: "test/provider", releaseId: "v2", artifact }, {}),
    ).rejects.toThrow();
  });

  it("keeps distinct release aliases while sharing one producer's compiled artifact", async () => {
    const lookups = resolveArtifact(
      "one_producer_container",
      "https://plugins.example.test/stable.js",
    );
    const first = await loadNodePluginArtifact(
      { pluginId: "test/one-producer", releaseId: "v1", artifact },
      {},
    );
    const next = await loadNodePluginArtifact(
      {
        pluginId: "test/one-producer",
        releaseId: "v2",
        artifact: { ...artifact, expose: "./feature-v2" },
      },
      {},
    );
    expect(first).toMatchObject({ container: "one_producer_container", expose: "feature" });
    expect(next).toMatchObject({ container: "one_producer_container", expose: "feature-v2" });
    expect(lookups).toHaveLength(2);
    expect(new Set(lookups).size).toBe(2);
  });

  it("rejects invalid manifest boundaries before fetching or evaluating code", async () => {
    resolveArtifact(undefined, "https://plugins.example.test/remoteEntry.js");
    for (const entry of [
      "file:///plugins/mf-manifest.json",
      "https://user:secret@plugins.example.test/mf-manifest.json",
      "https://plugins.example.test/mf-manifest.json#fragment",
    ]) {
      await expect(
        loadNodePluginArtifact(
          { pluginId: "test/invalid", releaseId: "v1", artifact: { ...artifact, entry } },
          {},
        ),
      ).rejects.toThrow();
    }
    expect(runtime.createInstance).not.toHaveBeenCalled();
    await expect(
      loadNodePluginArtifact({ pluginId: "test/invalid", releaseId: "v1", artifact }, {}),
    ).rejects.toThrow();
  });
});

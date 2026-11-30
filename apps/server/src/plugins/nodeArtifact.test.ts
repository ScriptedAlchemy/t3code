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
      return { request, resolution };
    },
  }));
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
    ).rejects.toThrow("already belongs to another artifact");

    resolveArtifact("shared_family_container", "https://plugins.example.test/changed.js");
    await expect(
      loadNodePluginArtifact({ pluginId: "test/provider", releaseId: "v2", artifact }, {}),
    ).rejects.toThrow("already belongs to another artifact");
  });

  it("keeps distinct release aliases while sharing one producer's compiled artifact", async () => {
    resolveArtifact("one_producer_container", "https://plugins.example.test/stable.js");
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
    expect(first).toMatchObject({
      resolution: {
        remote: { name: "one_producer_container", alias: expect.stringMatching(/^t3_plugin_/) },
        remoteInfo: {
          name: "one_producer_container",
          entry: "https://plugins.example.test/stable.js",
        },
      },
    });
    expect(next).toMatchObject({ request: expect.stringMatching(/\/feature-v2$/) });
    expect(runtime.createInstance.mock.calls[0]![0].name).not.toBe(
      runtime.createInstance.mock.calls[1]![0].name,
    );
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
    ).rejects.toThrow("compiled container name");
  });
});

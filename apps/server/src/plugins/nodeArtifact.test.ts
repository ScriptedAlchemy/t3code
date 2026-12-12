import { describe, expect, it } from "vite-plus/test";
import { nodeArtifactRequest } from "./nodeArtifact.ts";

const artifact = { entry: "https://plugins.example.test/mf-manifest.json", expose: "./feature" };
const entry = "https://plugins.example.test/remoteEntry.js";

function resolve(
  input: Parameters<typeof nodeArtifactRequest>[0],
  entryGlobalName?: string,
  url = entry,
) {
  const { alias, afterResolve, request } = nodeArtifactRequest(input);
  const result = afterResolve({
    remote: { name: alias },
    remoteInfo: { name: alias, entry: url, entryGlobalName },
    remoteSnapshot: {},
  });
  expect(result.remote).toMatchObject({ alias, name: entryGlobalName });
  expect(result.remoteInfo).toMatchObject({ alias, name: entryGlobalName });
  expect(request).toBe(`${alias}/${input.artifact.expose.slice(2)}`);
  return alias;
}

describe("shared Node artifact loading", () => {
  it("reserves a compiled container across provider and feature runtime instances", () => {
    const input = {
      pluginId: "test/provider",
      releaseId: "v1",
      artifact: { ...artifact, expose: "./provider" },
    };
    const name = "shared_family_container";
    resolve(input, name);
    expect(() => resolve({ pluginId: "test/feature", releaseId: "v1", artifact }, name)).toThrow(
      "already belongs",
    );
    expect(() =>
      resolve(
        { ...input, releaseId: "v2", artifact },
        name,
        "https://plugins.example.test/changed.js",
      ),
    ).toThrow("already belongs");
  });

  it("keeps distinct release aliases while sharing one producer's compiled artifact", () => {
    const input = { pluginId: "test/one-producer", releaseId: "v1", artifact };
    const name = "one_producer_container";
    const first = resolve(input, name);
    const next = resolve(
      { ...input, releaseId: "v2", artifact: { ...artifact, expose: "./feature-v2" } },
      name,
    );
    expect(first).not.toBe(next);
  });

  it("rejects invalid manifest boundaries before fetching or evaluating code", () => {
    const input = { pluginId: "test/invalid", releaseId: "v1", artifact };
    for (const entry of [
      "file:///plugins/mf-manifest.json",
      "https://user:secret@plugins.example.test/mf-manifest.json",
      "https://plugins.example.test/mf-manifest.json#fragment",
    ]) {
      expect(() => nodeArtifactRequest({ ...input, artifact: { ...artifact, entry } })).toThrow();
    }
    expect(() => resolve(input)).toThrow("compiled container name");
  });
});

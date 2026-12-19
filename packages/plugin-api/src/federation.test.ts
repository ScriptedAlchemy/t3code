import { createInstance, registerGlobalPlugins } from "@module-federation/runtime";
import { describe, expect, it } from "vite-plus/test";

import { validateManifest } from "./artifactInstallation.ts";
import * as Feature from "./feature.ts";
import { enableNestedRemotes } from "./federation.ts";

const app = { federationContainerName: "t3_api", entry: "t3:plugin-api", moduleName: "feature" };
const child = {
  federationContainerName: "nested_tools",
  entry: "./tools/mf-manifest.json",
  moduleName: "read",
};
const manifest = (globalName: string, remotes: unknown[], ...exports: string[]) => ({
  name: globalName,
  metaData: {
    globalName,
    buildInfo: { buildVersion: "1" },
    publicPath: "auto",
    remoteEntry: { name: "remoteEntry.js", path: "", type: "global" },
  },
  remotes,
  shared: [],
  exposes: exports.map((name) => ({ name, assets: { js: { sync: ["chunk.js"], async: [] } } })),
});
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("installed federation manifests", () => {
  const parent = manifest("nested_parent", [child, { ...child, moduleName: "write" }], "feature");
  const tools = manifest("nested_tools", [app], "read", "write");
  const files = new Map([
    ["node/mf-manifest.json", bytes(parent)],
    ["node/remoteEntry.js", bytes("")],
    ["node/chunk.js", bytes("")],
    ["node/tools/mf-manifest.json", bytes(tools)],
    ["node/tools/remoteEntry.js", bytes("")],
    ["node/tools/chunk.js", bytes("")],
  ]);

  it("verifies every imported expose and asset, including repeated imports of a child", () => {
    const check = (inventory: typeof files) =>
      validateManifest(bytes(parent), "node/mf-manifest.json", "./feature", inventory, "feature");
    check(files);
    const changed = new Map(files);
    changed.set("node/tools/mf-manifest.json", bytes(manifest("nested_tools", [app], "read")));
    expect(() => check(changed)).toThrow("container or export");
    for (const path of ["mf-manifest.json", "remoteEntry.js", "chunk.js"]) {
      const missing = new Map(files);
      missing.delete("node/tools/" + path);
      expect(() => check(missing)).toThrow("absent from inventory");
    }
  });

  it.each([
    { ...child, entry: "https://example.test/mf-manifest.json" },
    { ...child, entry: "./../web/mf-manifest.json" },
    { ...child, entry: "./%2e%2e/mf-manifest.json" },
    { ...child, entry: "./tools/remoteEntry.js" },
    { ...child, federationContainerName: "other_container" },
    { ...child, version: "other" },
    { ...app, entry: "./tools/mf-manifest.json" },
    { ...app, moduleName: "../internal" },
    { ...app, federationContainerName: "other_app" },
    {
      federationContainerName: "nested_parent",
      entry: "./mf-manifest.json",
      moduleName: "feature",
    },
  ])("rejects unconfined, mismatched or cyclic imports %o", (remote) => {
    const invalid = bytes({ ...parent, remotes: [remote] });
    expect(() =>
      validateManifest(invalid, "node/mf-manifest.json", "./feature", files, "feature"),
    ).toThrow();
  });

  it("refuses imports outside the receiving host's share table before activation", () => {
    const check = (moduleName: string, kind: "feature" | "provider") =>
      validateManifest(
        bytes({ ...parent, remotes: [{ ...app, moduleName }] }),
        "node/mf-manifest.json",
        "./feature",
        files,
        kind,
      );
    check("feature-server", "feature");
    check("release", "provider");
    expect(() => check("feature-server", "provider")).toThrow("does not provide");
    expect(() => check("feature-client", "feature")).toThrow("does not provide");
  });

  it("checks the child's public path and dependencies even when its own assets exist", () => {
    for (const invalid of [
      { ...tools, metaData: { ...tools.metaData, publicPath: "https://example.test/" } },
      { ...tools, remotes: [{ ...child, entry: "./missing/mf-manifest.json" }] },
    ]) {
      const changed = new Map(files).set("node/tools/mf-manifest.json", bytes(invalid));
      expect(() =>
        validateManifest(bytes(parent), "node/mf-manifest.json", "./feature", changed, "feature"),
      ).toThrow();
    }
  });
});

describe("nested remote registration", () => {
  it.each(["http://127.0.0.1:43121/nonce", "t3code://app"])(
    "resolves children from the parent at %s and returns the host's exact API",
    async (base) => {
      const name = base.startsWith("http") ? "node_parent" : "web_parent";
      const entry = `${base}/federation/installed/${"a".repeat(64)}/target/mf-manifest.json`;
      const host = createInstance({
        name: name + "_host",
        remotes: [],
        shared: { "@t3tools/plugin-api/feature": { version: "1.0.0", lib: () => Feature } },
        shareStrategy: "loaded-first",
        plugins: [
          {
            name: "test-manifest",
            fetch: async () => Response.json(manifest(name, [child, app], "feature")),
          },
        ],
      });
      enableNestedRemotes(host, registerGlobalPlugins);
      await host.snapshotHandler.loadRemoteSnapshotInfo({ moduleInfo: { name, entry } });
      const plugin = createInstance({
        name,
        remotes: [child, app].map(({ federationContainerName, entry }) => ({
          name: federationContainerName,
          entry,
        })),
        shareStrategy: "loaded-first",
      });
      expect(plugin.options.remotes[0]).toMatchObject({ entry: new URL(child.entry, entry).href });
      expect(await plugin.loadRemote("t3_api/feature")).toBe(Feature);
      await expect(plugin.loadRemote("t3_api/feature-server")).rejects.toThrow("does not provide");
      expect(() =>
        plugin.registerRemotes([
          { name: "nested_tools", entry: "https://example.test/other.json" },
        ]),
      ).toThrow("verified manifest");
    },
  );
});

import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const [sdk, platform, architecture] = process.argv.slice(2);
const { currentFeatureSdkTarget, featureSdkTargetProblem } = await import(
  NodeURL.pathToFileURL(NodePath.join(sdk, "feature-sdk-target.mjs"))
);
const descriptor = JSON.parse(
  await NodeFSP.readFile(NodePath.join(sdk, "feature-sdk.json"), "utf8"),
);
const problem = featureSdkTargetProblem(descriptor, currentFeatureSdkTarget(process));
if (problem) throw new Error(problem);

const { createRslib } = await import("@rslib/core");
const { featureResourceDirectory } = await import("@t3tools/plugin-api/feature-resources");
const { featureHostCompatibility } = await import("@t3tools/plugin-api/feature-sharing");
const { consumerConfig } = await import("./rslib.config.mjs");
const cwd = import.meta.dirname;
for (const target of ["node", "web"]) {
  await (await createRslib({ cwd, config: consumerConfig(target) })).build();
  await NodeFSP.rm(NodePath.join(cwd, "dist", target, "mf-stats.json"), { force: true });
}

const { preparePluginArtifacts } = await import(
  NodeURL.pathToFileURL(NodePath.join(sdk, "staging.mjs"))
);
const identity = { pluginId: "fixture/sdk", releaseId: "fixture-v1" };
const targets = {
  node: "node/mf-manifest.json",
  web: "web/mf-manifest.json",
  resources: "resources/" + featureResourceDirectory(identity.pluginId, identity.releaseId),
};
const resources = NodePath.join(cwd, "dist", targets.resources);
await NodeFSP.mkdir(resources, { recursive: true });
await NodeFSP.writeFile(NodePath.join(resources, "example.txt"), "sdk fixture");
const { lock } = await preparePluginArtifacts({
  release: {
    ...identity,
    ...featureHostCompatibility,
    format: 29,
    operations: [{ localId: "inspect", version: "1", scope: "project", access: "read" }],
    contributions: [],
    artifacts: {
      node: { entry: "http://127.0.0.1:1/unavailable/mf-manifest.json", expose: "./feature" },
      web: { entry: "/unavailable/mf-manifest.json", expose: "./ui" },
    },
  },
  files: NodePath.join(cwd, "dist"),
  store: NodePath.join(cwd, "store"),
  platforms: [platform],
  architectures: [architecture],
  targets,
});
console.log("staging " + lock.plugins[0].inventorySha256);

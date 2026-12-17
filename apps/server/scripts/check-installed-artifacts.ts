#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- This executable proves independently built artifacts across fresh OS processes.
// oxlint-disable effecttsgo/global-console -- The executable emits bounded synthetic proof evidence.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { fixtureRelease } from "@t3tools/provider-fixture/release";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  preparePluginArtifacts,
  stageInstalledPluginStore,
} from "../../../scripts/lib/plugin-artifact-staging.ts";
import * as ArtifactStore from "../src/plugins/ArtifactStore.ts";
import * as ProviderDriverCatalog from "../src/provider/ProviderDriverCatalog.ts";
import * as ServerConfig from "../src/config.ts";

if (process.argv[2] === "--child") {
  const input = JSON.parse(await NodeFSP.readFile(process.argv[3]!, "utf8"));
  NodeAssert.equal(process.env.T3CODE_PROVIDER_PLUGINS, undefined);
  NodeAssert.equal(process.env.T3CODE_PLUGIN_ARTIFACT_LOCK, undefined);
  const catalog = await Effect.runPromise(
    ProviderDriverCatalog.ProviderDriverCatalog.pipe(
      Effect.provide(
        ProviderDriverCatalog.layer.pipe(
          Layer.provide(ArtifactStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), input.home)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Effect.scoped,
    ),
  );
  NodeAssert.equal(
    catalog.providerPlugins?.find((plugin) => plugin.pluginId === input.pluginId)?.available,
    true,
  );
  NodeAssert.ok(catalog.drivers.some((driver) => driver.driverKind === input.driverKind));
  console.log("Verified installed provider through the host registry.");
} else {
  const root = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "t3-installed-artifact-proof-"),
  );
  try {
    const files = NodePath.join(root, "producer-files");
    const producer = NodeURL.fileURLToPath(
      new URL("../../../packages/provider-fixture/dist/federation/", import.meta.url),
    );
    await NodeFSP.cp(producer, files, { recursive: true });
    const prepared = await preparePluginArtifacts({
      release: fixtureRelease(
        "http://127.0.0.1:1/unavailable/mf-manifest.json",
        "/unavailable/mf-manifest.json",
      ),
      files,
      store: NodePath.join(root, "store"),
      platforms: ["linux", "darwin", "win32"],
      architectures: ["x64", "arm64"],
      targets: { node: "node/mf-manifest.json", web: "web/mf-manifest.json" },
    });
    const config = NodePath.join(root, "selected.json");
    const packaged = NodePath.join(root, "packaged/plugin-artifacts");
    await stageInstalledPluginStore(
      packaged,
      {
        T3CODE_PLUGIN_ARTIFACT_STORE: NodePath.join(root, "store"),
        T3CODE_PLUGIN_ARTIFACT_LOCK: JSON.stringify(prepared.lock),
        T3CODE_PROVIDER_PLUGINS: JSON.stringify({
          format: 1,
          plugins: [{ enabled: true, release: prepared.release }],
        }),
      },
      // oxlint-disable-next-line t3code/no-global-process-runtime -- This packaging executable runs outside the child host's Effect runtime.
      process.platform,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- The packager must stage artifacts for the fresh child process architecture.
      process.arch,
    );
    const preparedDriver = prepared.release.providers[0];
    if (preparedDriver === undefined)
      throw new Error("The installed provider fixture must declare its driver.");
    await NodeFSP.writeFile(
      config,
      JSON.stringify({
        home: NodePath.join(root, "home"),
        pluginId: prepared.release.pluginId,
        driverKind: preparedDriver.driverKind,
      }),
    );
    const childEnvironment = { ...process.env };
    for (const key of [
      "T3CODE_PROVIDER_PLUGINS",
      "T3CODE_FEATURE_PLUGINS",
      "T3CODE_UI_PLUGINS",
      "T3CODE_SECRET_PROVIDER_PLUGINS",
      "T3CODE_PLUGIN_ARTIFACT_STORE",
      "T3CODE_PLUGIN_ARTIFACT_LOCK",
    ])
      delete childEnvironment[key];
    childEnvironment.T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE = packaged;
    const run = () =>
      new Promise<void>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodeURL.fileURLToPath(import.meta.url), "--child", config],
          { env: childEnvironment, stdio: ["ignore", "pipe", "pipe"] },
        );
        let output = "";
        const record = (data: Buffer) => {
          output = (output + data.toString("utf8")).slice(-16_384);
        };
        child.stdout.on("data", record);
        child.stderr.on("data", record);
        child.once("error", reject);
        child.once("exit", (code) =>
          code === 0
            ? resolve()
            : reject(new Error(`Installed artifact child failed (${code}): ${output}`)),
        );
      });
    await run();
    await NodeFSP.rm(files, { recursive: true });
    await NodeFSP.rm(NodePath.join(root, "store"), { recursive: true });
    await run();
    console.log(
      "Installed artifact proof passed: two fresh Node hosts, packaged release selection without launch configuration, actual emitted provider, offline restart, no producer store or origin.",
    );
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- This executable proves independently built artifacts across fresh OS processes.
// oxlint-disable effecttsgo/global-console -- The executable emits bounded synthetic proof evidence.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { decodeProviderPluginSelection } from "@t3tools/plugin-api/release";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import * as Effect from "effect/Effect";

import { preparePluginArtifacts } from "../../../scripts/lib/plugin-artifact-staging.ts";
import * as ArtifactStore from "../src/plugins/ArtifactStore.ts";
import { loadProviderPlugins } from "../src/plugins/providerPlugins.ts";

if (process.argv[2] === "--child") {
  const input = JSON.parse(await NodeFSP.readFile(process.argv[3]!, "utf8"));
  const selection = decodeProviderPluginSelection({
    format: 1,
    plugins: [{ enabled: true, release: input.release }],
  });
  const catalog = await Effect.runPromise(
    loadProviderPlugins(selection).pipe(
      Effect.provide(ArtifactStore.layerFromLock(input.store, input.lock)),
      Effect.scoped,
    ),
  );
  NodeAssert.equal(
    catalog.providerPlugins.find((plugin) => plugin.pluginId === input.release.pluginId)?.available,
    true,
  );
  NodeAssert.ok(
    catalog.drivers.some((driver) => driver.driverKind === input.release.providers[0].driverKind),
  );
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
    await NodeFSP.writeFile(
      config,
      JSON.stringify({ ...prepared, store: NodePath.join(root, "store") }),
    );
    const run = () =>
      new Promise<void>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodeURL.fileURLToPath(import.meta.url), "--child", config],
          { stdio: ["ignore", "pipe", "pipe"] },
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
    await NodeFSP.rm(NodePath.join(root, "store/staged"), { recursive: true });
    await run();
    console.log(
      "Installed artifact proof passed: two fresh Node hosts, actual emitted provider, offline restart, no producer origin.",
    );
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

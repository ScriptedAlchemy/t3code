// Opt-in cross-repository test. Set TRACEDECAY_ROOT, T3_PR_LENS_DIST and
// T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE to the checkout, emitted remote and test installation.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import { loadConfigFromFile } from "vite-plus";
import { startVitest } from "vite-plus/test/node";

const web = NodePath.resolve(import.meta.dirname, "..");
const file = "test/pr-lens-installed.browser.test.tsx";

async function browserConfig(t, scope) {
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pr-lens-review-"));
  t.after(() => NodeFSP.rm(scratch, { recursive: true, force: true }));
  const publicDir = NodePath.join(scratch, "public");
  await NodeFSP.mkdir(NodePath.join(publicDir, "federation"), { recursive: true });
  await NodeFSP.symlink(
    NodePath.resolve(process.env.T3_PR_LENS_DIST),
    NodePath.join(publicDir, "federation/pr-lens"),
    "dir",
  );
  const { config } = await loadConfigFromFile(
    { command: "serve", mode: "test" },
    NodePath.join(import.meta.dirname, "host-context-ui.vite.config.ts"),
    web,
    undefined,
    undefined,
    "runner",
  );
  config.publicDir = publicDir;
  config.cacheDir = NodePath.join(scratch, "vite");
  config.plugins = config.plugins
    .flat(Infinity)
    .filter((p) => !String(p?.name).includes("tanstack-router"));
  // Only the synthetic browser transport needs its fixed IDs aligned with the Node fixture.
  // The browser must send the exact runtime scope without rewriting requests in transit.
  config.plugins.push({
    name: "review-fixture-scope",
    resolveId(source, importer) {
      if (
        source === "./driver.ts" &&
        importer?.endsWith("/client-runtime/src/connection/layer.ts")
      ) {
        return NodePath.join(web, "test/composer-ui.driver.ts");
      }
    },
    enforce: "pre",
    transform(code, id) {
      if (id.endsWith("/test/fakeEnvironment.ts")) {
        return code
          .replaceAll('"environment-render"', JSON.stringify(scope.environmentId))
          .replaceAll('"project-render"', JSON.stringify(scope.projectId));
      }
    },
  });
  config.test.include = [file];
  config.optimizeDeps.entries = [file];
  return config;
}

NodeTest.test("installed TraceDecay feeds the emitted review inside T3", async (t) => {
  process.env.T3_ROOT = NodePath.resolve(web, "../..");
  const { installedHostCode, symbol } = await import(
    NodeURL.pathToFileURL(
      NodePath.resolve(process.env.TRACEDECAY_ROOT, "plugin/t3/test/hostCodeFixture.mjs"),
    )
  );
  const { host, edit, head, git, scope, workspaceRoot } = await installedHostCode(t);
  const config = await browserConfig(t, scope);
  const path = symbol.filePath;
  const text = await NodeFSP.readFile(NodePath.join(workspaceRoot, path), "utf8");
  NodeAssert.equal(
    git(workspaceRoot, "rev-parse", head + ":" + path),
    git(workspaceRoot, "hash-object", "--no-filters", path),
  );
  const sha256 = NodeCrypto.createHash("sha256").update(text).digest("hex");
  await host.run(
    Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const plugin = runtime.catalog.find((row) => row.pluginId === "tracedecay/workspace");
      NodeAssert.ok(plugin?.available);
      const execute = Effect.runPromiseWith(yield* Effect.context());
      yield* Effect.promise(async () => {
        const commands = {
          reviewFixture: async () => ({ plugin, head, text, scope, workspaceRoot }),
          saveEdit: async () => {
            await edit("dirty");
            NodeAssert.equal(git(workspaceRoot, "rev-parse", "HEAD"), head);
          },
          reviewRead: async (_, input) => {
            NodeAssert.deepEqual(input.scope, scope);
            NodeAssert.equal(input.generation, plugin.generation);
            NodeAssert.equal(input.pluginId, plugin.pluginId);
            NodeAssert.equal(input.releaseId, plugin.releaseId);
            NodeAssert.equal(input.operationId, "code-query");
            const response = await execute(runtime.invoke(input, host.principal));
            const { value } = response;
            NodeAssert.equal(value.checkoutPath, workspaceRoot);
            NodeAssert.equal(value.index.headCommit, head);
            if (value.operation === "affected") {
              NodeAssert.deepEqual(input.input.lineRanges, [{ start: 2, end: 2 }]);
              NodeAssert.deepEqual(
                value.sourceDigests.find((d) => d.path === path),
                { path, digest: sha256, verified: true },
              );
              const [group] = value.symbolGroups;
              NodeAssert.equal(value.nodes.find((n) => n.id === group.symbol).name, "greet");
              NodeAssert.deepEqual(
                group.tests.map((id) => value.nodes.find((n) => n.id === id).name),
                ["reaches"],
              );
            }
            return response;
          },
        };
        const vitest = await startVitest(
          [file],
          {
            root: web,
            config: false,
            watch: false,
            run: true,
            maxWorkers: 1,
            fileParallelism: false,
            cache: false,
            api: { port: 24282, strictPort: true },
            browser: { commands },
          },
          config,
        );
        try {
          const tests = vitest.state.getFiles();
          NodeAssert.equal(tests.length, 1);
          NodeAssert.equal(tests[0].result?.state, "pass");
        } finally {
          await vitest.close();
        }
      });
    }),
  );
});

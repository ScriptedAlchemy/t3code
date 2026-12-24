// oxlint-disable effecttsgo/node-builtin-import -- verifies test discovery in a disposable project.
import { expect, it } from "@rstest/core";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { listTestFiles } from "./sharded-tests.ts";

it("uses the configured include and splits every file exactly once by recorded time", async () => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "test-shards-")),
  );
  try {
    await NodeFSP.mkdir(NodePath.join(root, "node_modules"));
    await NodeFSP.symlink(
      NodePath.resolve(import.meta.dirname, "../../node_modules/rstack"),
      NodePath.join(root, "node_modules/rstack"),
      "dir",
    );
    await NodeFSP.writeFile(NodePath.join(root, "package.json"), '{"type":"module"}');
    await NodeFSP.writeFile(
      NodePath.join(root, "rstack.config.ts"),
      `import {define} from "rstack";
       define.test({include:["included/*.{test,spec}.ts"]});`,
    );
    await NodeFSP.mkdir(NodePath.join(root, "included"));
    const included = [
      "included/a.test.ts",
      "included/b.test.ts",
      "included/c.test.ts",
      "included/d.spec.ts",
    ];
    for (const file of [...included, "excluded.test.ts"]) {
      await NodeFSP.writeFile(NodePath.join(root, file), "export {};");
    }
    const first = listTestFiles(root, "1/2");
    const second = listTestFiles(root, "2/2");
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    expect([...first, ...second].sort()).toEqual(included.map((file) => NodePath.join(root, file)));
    await NodeFSP.mkdir(NodePath.join(root, "src/testUtils"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(root, "src/testUtils/shardWeights.json"),
      '{"included/c.test.ts":60}',
    );
    expect(listTestFiles(root, "1/2")).toEqual([NodePath.join(root, "included/c.test.ts")]);
    expect(listTestFiles(root, "2/2")).toHaveLength(3);
    expect(() => listTestFiles(root, "0/2")).toThrow("Shard must be");
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

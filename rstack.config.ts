// oxlint-disable effecttsgo/node-builtin-import -- Rstack loads test configuration before the test runtime.
import * as NodePath from "node:path";
import { define } from "rstack";
import { sharedConfig, sharedTest, TEST_EXCLUDE } from "./rstack.shared.ts";
import { testWorkerLimit } from "./packages/shared/src/testing/workerLimit.ts";
import { cliTestFiles } from "./scripts/lib/cli-test-files.ts";

const packageProjects = [
  "apps/desktop",
  "apps/mobile",
  "apps/mobile-nitro",
  "apps/server",
  "apps/web",
  "packages/client-runtime",
];

define.extends([sharedConfig]);

// A workspace borrowing this config runs from its own directory.
if (NodePath.relative(import.meta.dirname, process.cwd()) === "") {
  const files = await cliTestFiles();
  const owners =
    files &&
    new Set(
      files.map((file) =>
        file.startsWith("native/kde-snap-shot/")
          ? "apps/desktop"
          : (packageProjects.find((dir) => file.startsWith(`${dir}/`)) ?? "root"),
      ),
    );
  define.test({
    // Rstest reads `pool` only from the root config, so apps/server's own limit is lost here.
    pool: owners?.has("apps/server") ? { maxWorkers: 1 } : testWorkerLimit(),
    projects: [
      ...packageProjects.filter((dir) => !owners || owners.has(dir)),
      ...(!owners || owners.has("root")
        ? [
            {
              ...sharedTest,
              name: "root",
              exclude: [
                ...TEST_EXCLUDE,
                ...packageProjects.map((dir) => `${dir}/**`),
                "native/kde-snap-shot/**",
              ],
            },
          ]
        : []),
    ],
  });
}

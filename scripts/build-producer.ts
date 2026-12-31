#!/usr/bin/env node
// Package build scripts run this first: it builds what the given target copies.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A build step that needs no packages.
import * as NodeChildProcess from "node:child_process";

import { buildsFirst, type BuildTarget } from "./lib/build-order.ts";

const PACKAGES: Record<BuildTarget, string> = {
  web: "@t3tools/web",
  server: "t3",
  desktop: "@t3tools/desktop",
  docs: "@t3tools/docs",
  marketing: "@t3tools/marketing",
};

const producer = buildsFirst(process.argv[2] as BuildTarget);
if (producer === undefined) throw new Error(`Nothing builds before "${process.argv[2]}".`);

// One command string through the shell, as pnpm is a .cmd file on Windows.
const result = NodeChildProcess.spawnSync(`pnpm --filter ${PACKAGES[producer]} run build`, {
  shell: true,
  stdio: "inherit",
});
process.exit(result.status ?? 1);

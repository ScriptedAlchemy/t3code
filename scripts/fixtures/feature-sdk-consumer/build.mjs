import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { createRslib, loadConfig } from "@rslib/core";

const [sdk] = process.argv.slice(2);
const cwd = import.meta.dirname;
const { content } = await loadConfig({ cwd, path: NodePath.join(cwd, "rslib.config.mjs") });
await (await createRslib({ cwd, config: content })).build();
const staging = NodeURL.pathToFileURL(NodePath.join(sdk, "staging.mjs"));
const { artifactSha256 } = await import(staging.href);
console.log(`staging ${artifactSha256("t3")}`);

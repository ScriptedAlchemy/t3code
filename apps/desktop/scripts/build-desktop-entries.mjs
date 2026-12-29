import * as NodePath from "node:path";
import { createRslib } from "@rslib/core";
import desktopConfig from "../rslib.config.ts";

export async function buildDesktopEntries(
  files,
  output,
  cwd = NodePath.join(import.meta.dirname, ".."),
) {
  const lib = desktopConfig.lib.flatMap((target) => {
    const entry = Object.fromEntries(
      Object.entries(target.source.entry).filter(([, path]) => files.includes(path.slice(2))),
    );
    return Object.keys(entry).length ? [{ ...target, source: { entry } }] : [];
  });
  if (lib.flatMap((target) => Object.keys(target.source.entry)).length !== files.length)
    throw new Error("Missing desktop build entry");
  const rslib = await createRslib({
    cwd,
    config: {
      ...desktopConfig,
      lib,
      output: { ...desktopConfig.output, distPath: { root: output }, sourceMap: false },
    },
  });
  await rslib.build();
}

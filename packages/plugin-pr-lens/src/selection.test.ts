// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test reads the published selection example from disk.
import * as NodeFS from "node:fs";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import {
  decodeUiPluginSelection,
  validateUiReleaseCompatibility,
} from "@t3tools/plugin-api/ui-release";
import { expect, it } from "vite-plus/test";

import { prLensRelease } from "./release.ts";

it("ships a selection example the host accepts for this release", () => {
  const example: unknown = JSON.parse(
    NodeFS.readFileSync(new URL("../examples/selection.json", import.meta.url), "utf8"),
  );
  const selection = decodeUiPluginSelection(example);
  const release = selection.plugins[0]?.release;
  expect(release).toBeDefined();
  validateUiReleaseCompatibility(release!, uiHostCompatibility);
  expect(release).toEqual(prLensRelease());
});

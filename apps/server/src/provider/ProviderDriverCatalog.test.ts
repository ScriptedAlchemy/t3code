import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";

import { ProviderDriverCatalog, layer } from "./ProviderDriverCatalog.ts";

const driverKinds = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "fx",
  "opencode",
  "antigravity",
  "kiro",
  "pi",
  "muse",
  "acpRegistry",
];
const usageKinds = [
  "claudeAgent",
  "codex",
  "grok",
  "pi",
  "opencode",
  "muse",
  "antigravity",
  "cursor",
];

describe("ProviderDriverCatalog", () => {
  it.effect("keeps the built-in catalogs when federation is not configured", () =>
    Effect.gen(function* () {
      const catalog = yield* ProviderDriverCatalog;
      expect(catalog.drivers.map((driver) => driver.driverKind)).toEqual(driverKinds);
      expect(catalog.usageDrivers.map((driver) => driver.driverKind)).toEqual(usageKinds);
      expect(
        catalog.drivers.find((driver) => driver.driverKind === "grok")?.metadata.displayName,
      ).toBe("Grok");
    }).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-default-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );
});

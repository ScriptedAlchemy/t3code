import { createInstance } from "@module-federation/runtime";
import { uiHostContextShareKeys } from "@t3tools/plugin-api/ui-sharing";
import reactRouterPackageJson from "@tanstack/react-router/package.json" with { type: "json" };
import * as ReactRouter from "@tanstack/react-router";
import * as GtReact from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import remotePackageJson from "../../../../packages/plugin-host-context/package.json" with { type: "json" };
import { uiClientShares } from "./uiShares";

// Mirrors the consume record a generated remoteEntry passes for `import: false`: the remote owns
// no copy and asks the host's share scope for the singleton it was built against.
const consume = (requiredVersion: string) => ({
  customShareInfo: {
    shareScope: "default",
    shareConfig: { requiredVersion, strictVersion: true, singleton: true },
  },
});

const host = () =>
  createInstance({
    name: "ui_shares_proof_host",
    remotes: [],
    shared: uiClientShares,
    shareStrategy: "loaded-first",
  });

describe("host context shares", () => {
  it.each(uiHostContextShareKeys)(
    "shares %s as a strict singleton at the host's exact version",
    (key) => {
      expect(uiClientShares[key]?.shareConfig).toMatchObject({
        singleton: true,
        strictVersion: true,
      });
      expect(uiClientShares[key]?.version).toBe(
        key === "@tanstack/react-router"
          ? reactRouterPackageJson.version
          : remotePackageJson.dependencies["gt-react"],
      );
    },
  );

  it("hands a remote the host's own router and translation modules, not a second copy", async () => {
    const instance = host();
    for (const key of uiHostContextShareKeys) {
      const factory = await instance.loadShare(key, consume(uiClientShares[key]!.version));
      if (factory === false) throw new Error(`expected the host to provide ${key}`);
      const module = await factory();
      expect(module).toBe(key === "@tanstack/react-router" ? ReactRouter : GtReact);
    }
  });
});

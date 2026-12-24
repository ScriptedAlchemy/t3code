import { describe, expect, it } from "@rstest/core";

import {
  makeUiHostContextShares,
  uiClientShareKeys,
  uiHostContextProducerShares,
  uiHostContextShareKeys,
} from "./uiSharing.ts";

const versions = { reactRouter: "1.170.10", gtReact: "12.0.0-samsara.21" };

describe("UI host context sharing", () => {
  it("keeps the opt-in contexts out of the share list every producer resolves", () => {
    for (const key of uiHostContextShareKeys) expect(uiClientShareKeys).not.toContain(key);
  });

  it("lets a router-only producer build without installing the translation library", () => {
    const routerOnly = uiHostContextProducerShares({ reactRouter: "1.2.3" }, (name) => {
      if (name !== "@tanstack/react-router") throw new Error("Package is not installed");
      return "/router/index.js";
    });
    expect(routerOnly["@tanstack/react-router"]?.requiredVersion).toBe("1.2.3");
    expect(routerOnly["/router/index.js"]?.import).toBe(false);
    expect(routerOnly["gt-react"]).toBeUndefined();
  });

  it("registers a producer's opt-in without bundling its own copy", () => {
    const shares = uiHostContextProducerShares(versions, (key) => `/resolved/${key}.mjs`);
    for (const key of uiHostContextShareKeys) {
      const expected = {
        singleton: true,
        strictVersion: true,
        requiredVersion: versions[key === "gt-react" ? "gtReact" : "reactRouter"],
        shareKey: key,
        import: false,
      };
      expect(shares[key]).toEqual(expected);
      expect(shares[`/resolved/${key}.mjs`]).toEqual(expected);
    }
  });

  it("builds host shares that hand over the host's own module for each context", () => {
    const router = { useRouter: () => null };
    const gt = { useGT: () => ({}) };
    const shares = makeUiHostContextShares(
      { "@tanstack/react-router": router, "gt-react": gt },
      versions,
    );
    expect(shares["@tanstack/react-router"]?.lib()).toBe(router);
    expect(shares["gt-react"]?.lib()).toBe(gt);
    expect(shares["@tanstack/react-router"]?.version).toBe("1.170.10");
  });
});

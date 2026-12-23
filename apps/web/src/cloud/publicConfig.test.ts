import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  rs.unstubAllEnvs();
  rs.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("uses desktop defaults only when the frontend has no Connect deployment", () => {
    const connectConfig = {
      clerkPublishableKey: `pk_live_${btoa("clerk.example.com$")}`,
      clerkJwtTemplate: "desktop",
      relayUrl: "https://relay.example.com",
    };
    rs.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "");
    rs.stubEnv("VITE_CLERK_JWT_TEMPLATE", "");
    rs.stubEnv("VITE_T3CODE_RELAY_URL", "");
    rs.stubGlobal("window", { desktopBridge: {} });
    expect(hasCloudPublicConfig()).toBe(false);

    rs.stubGlobal("window", { desktopBridge: { connectConfig } });
    expect(resolveCloudPublicConfig()).toMatchObject(connectConfig);
    expect(hasCloudPublicConfig()).toBe(true);

    rs.stubEnv("VITE_T3CODE_RELAY_URL", "https://self-hosted.example.test");
    expect(hasCloudPublicConfig()).toBe(false);
    expect(resolveCloudPublicConfig().clerkPublishableKey).toBeNull();

    rs.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_self_hosted");
    rs.stubEnv("VITE_CLERK_JWT_TEMPLATE", "self-hosted");
    expect(resolveCloudPublicConfig()).toMatchObject({
      clerkPublishableKey: "pk_test_self_hosted",
      clerkJwtTemplate: "self-hosted",
      relayUrl: "https://self-hosted.example.test",
    });
  });

  it("rejects an insecure relay URL", () => {
    rs.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    rs.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    rs.stubEnv("VITE_T3CODE_RELAY_URL", "http://relay.example.test");

    expect(hasCloudPublicConfig()).toBe(false);
  });

  describe("browser origins", () => {
    beforeEach(() => {
      rs.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
      rs.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
      rs.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    });

    it.each(["https://example.com", "https://nightly.app.example.com:443"])(
      "enables production auth on the configured root and subdomains: %s",
      (origin) => {
        rs.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(true);
      },
    );

    it.each(["http://localhost:3773", "https://machine.example.ts.net"])(
      "disables production auth on private browser origins: %s",
      (origin) => {
        rs.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it("keeps production keys available in the Electron auth shell", () => {
      rs.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

      expect(hasCloudPublicConfig()).toBe(true);
    });
  });
});

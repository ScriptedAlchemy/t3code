import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { resolvePrimaryEnvironmentHttpUrl } from ".";

function installTestBrowser(url: string) {
  rs.stubGlobal("window", {
    location: new URL(url),
    history: {
      replaceState: rs.fn(),
    },
  });
}

describe("environmentBootstrap", () => {
  beforeEach(() => {
    rs.restoreAllMocks();
    rs.useRealTimers();
    installTestBrowser("http://localhost/");
  });

  afterEach(() => {
    rs.unstubAllEnvs();
    rs.useRealTimers();
    rs.restoreAllMocks();
    rs.unstubAllGlobals();
  });

  it("uses https descriptor urls when the primary environment uses wss", () => {
    rs.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    rs.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    expect(resolvePrimaryEnvironmentHttpUrl("/.well-known/t3/environment")).toBe(
      "https://remote.example.com/.well-known/t3/environment",
    );
  });
});

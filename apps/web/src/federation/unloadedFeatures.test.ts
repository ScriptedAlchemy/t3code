import type { BrowserFeatureSelection } from "@t3tools/plugin-api/browser-selection";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { readUnloadedFeatures, rememberLoadedFeatures } from "./unloadedFeatures";

const selection = (...ids: string[]): BrowserFeatureSelection => ({
  format: 1,
  plugins: ids.map((pluginId) => ({
    enabled: pluginId !== "example/off",
    release: {
      format: 1,
      pluginId,
      releaseId: "one",
      hostApiVersion: "1",
      effectVersion: "4.0.0",
      reactVersion: "19.2.4",
      contributions: [{ kind: "toolbar", localId: "append", order: 0 }],
      artifacts: {
        web: {
          entry: `/federation/installed/${"a".repeat(64)}/web/mf-manifest.json`,
          expose: "./ui",
        },
      },
    },
  })),
});

afterEach(() => vi.unstubAllGlobals());

it("names the plugins that started after this page read the server's list", async () => {
  rememberLoadedFeatures(selection("example/early"));
  vi.stubGlobal("fetch", () =>
    Promise.resolve(Response.json(selection("example/early", "example/late", "example/off"))),
  );
  expect(await readUnloadedFeatures()).toEqual(new Set(["example/late@one"]));

  vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 204 })));
  expect(await readUnloadedFeatures()).toEqual(new Set());
});

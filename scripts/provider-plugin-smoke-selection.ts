import type { ProviderPluginSelection } from "@t3tools/plugin-api/release";
import { fixtureRelease } from "@t3tools/provider-fixture/release";
import { grokPluginRelease } from "@t3tools/provider-cursor/federation/release";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { packPlugin } from "./lib/pack-plugin.ts";
import { packProviderPlugin } from "./pack-provider-plugin.ts";

export const stageFixtureDistribution = Effect.fn("ProviderFixture.stageDistribution")(function* (
  store: string,
  releaseId: "fixture-v1" | "fixture-v2",
) {
  const path = yield* Path.Path;
  const build = yield* path.fromFileUrl(
    new URL("../examples/provider-fixture/dist/federation", import.meta.url),
  );
  if (releaseId === "fixture-v1") {
    return { store, ...(yield* packProviderPlugin(build, store)) };
  }
  const fixture = fixtureRelease("./node/mf-manifest.json", "./web/mf-manifest.json");
  const release = {
    ...fixture,
    releaseId,
    artifacts: {
      node: { ...fixture.artifacts.node, expose: "./provider-v2" },
      web: { ...fixture.artifacts.web, expose: "./provider-v2" },
    },
  };
  return { store, ...(yield* packPlugin(release, build, store)) };
});

/** The packaged web build and each server launch select the same pair of release descriptors. */
export const packagedProviderSelection = (
  options: {
    readonly grokUnavailable?: boolean;
    readonly fixtureMismatch?: boolean;
  } = {},
): ProviderPluginSelection => {
  const fixture = fixtureRelease(
    "http://127.0.0.1:3102/mf-manifest.json",
    "/federation/fixture/mf-manifest.json",
  );
  return {
    format: 1,
    plugins: [
      {
        enabled: true,
        release: grokPluginRelease(
          `http://127.0.0.1:3101/${options.grokUnavailable ? "missing" : "mf-manifest"}.json`,
          "/federation/grok/mf-manifest.json",
        ),
      },
      {
        enabled: true,
        release: options.fixtureMismatch
          ? {
              ...fixture,
              releaseId: "fixture-v2",
              artifacts: {
                ...fixture.artifacts,
                node: { ...fixture.artifacts.node, expose: "./provider-v2" },
              },
            }
          : fixture,
      },
    ],
  };
};

if (import.meta.main) process.stdout.write(JSON.stringify(packagedProviderSelection()));

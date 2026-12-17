#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import {
  projectIndexRead,
  projectWorkerRelease,
} from "@t3tools/plugin-thread-context/project-worker-metadata";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import { chromium } from "playwright-core";
import { acquireProjectWorkerArtifacts } from "../packages/plugin-thread-context/scripts/artifacts.ts";
import { freePort, spawnLogged, startEnvironment } from "./mobile-behavior/environment.ts";

class ProjectIndexSearchError extends Schema.TaggedError<
  ProjectIndexSearchError,
  { readonly brand: unique symbol }
>()("ProjectIndexSearchError", {
  stage: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
const browserStep = <A>(stage: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ProjectIndexSearchError({ stage, cause }) });
const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeIndex = Schema.decodeUnknownEffect(projectIndexRead.output);
const keys = ["lookup:alpha", "lookup:beta"] as const;

export const checkProjectIndexSearch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-index-search-" });
  const fixture = yield* acquireProjectWorkerArtifacts(0);
  const webEntry = "/federation/thread-context/mf-manifest.json";
  const release = projectWorkerRelease(fixture.entry, webEntry);
  const selection = yield* encodeSelection({ format: 1, plugins: [{ enabled: true, release }] });
  const resources = path.join(root, "resources");
  const source = yield* path.fromFileUrl(
    new URL("../packages/plugin-thread-context/resources/", import.meta.url),
  );
  const owner = path.join(resources, featureResourceDirectory(release.pluginId, release.releaseId));
  yield* fs.makeDirectory(owner, { recursive: true });
  yield* fs.copy(source, owner);
  const env = yield* startEnvironment({
    baseDir: path.join(root, "env"),
    deviceHost: "127.0.0.1",
    serverEnv: { T3CODE_FEATURE_PLUGINS: selection, T3CODE_PLUGIN_RESOURCE_ROOT: resources },
    prepareWorkspace: (workspace) =>
      fs.writeFileString(path.join(workspace, "source.txt"), keys.join("\n")),
  });
  const config = yield* env.client["server.getConfig"]({});
  const plugin = config.featurePlugins?.find((item) => item.pluginId === release.pluginId);
  if (!plugin?.available || !plugin.generation)
    return yield* new ProjectIndexSearchError({ stage: "Project worker unavailable" });
  const scope = {
    type: "project" as const,
    environmentId: env.environmentId,
    projectId: env.projectId,
  };
  yield* env.client["plugins.invoke"]({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation: plugin.generation,
    requestId: "project-index-search-ready",
    operationId: projectIndexRead.localId,
    operationVersion: projectIndexRead.version,
    scope,
    input: {},
  }).pipe(
    Effect.flatMap((reply) => decodeIndex(reply.value)),
    Effect.repeat({ while: (reply) => !reply.record, schedule: Schedule.spaced("100 millis") }),
    Effect.timeout("30 seconds"),
  );
  const port = yield* freePort();
  const origin = `http://127.0.0.1:${port}`;
  const web = yield* path.fromFileUrl(new URL("../apps/web/", import.meta.url));
  yield* spawnLogged(
    ChildProcess.make("node", ["node_modules/@rsbuild/core/bin/rsbuild.js", "dev"], {
      cwd: web,
      stdin: "ignore",
      extendEnv: true,
      env: {
        PORT: String(port),
        T3CODE_DEV_WEB_HOST: "127.0.0.1",
        T3CODE_PORT: new URL(env.origin).port,
        T3CODE_FEATURE_PLUGINS: selection,
      },
      forceKillAfter: "5 seconds",
    }),
    path.join(root, "web.log"),
  );
  const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  yield* http.get(new URL(webEntry, origin)).pipe(
    Effect.flatMap((response) => response.json),
    Effect.retry({ schedule: Schedule.spaced("250 millis") }),
    Effect.timeout("60 seconds"),
  );
  const pairing = new URL(yield* env.pairingUrl());
  const browser = yield* Effect.acquireRelease(
    browserStep("Launch Chromium", () => chromium.launch()),
    (browser) => Effect.promise(() => browser.close()),
  );
  yield* browserStep("Open the two project index destinations", async () => {
    const context = await browser.newContext();
    const pairingPage = await context.newPage();
    // A navigation error can include the single-use pairing token in its URL.
    await pairingPage.goto(origin + pairing.pathname + pairing.search + pairing.hash).catch(() => {
      throw new Error("Could not open the browser pairing page.");
    });
    await pairingPage.waitForURL(
      (url) => url.origin === origin && url.pathname !== pairing.pathname,
    );
    // Pairing can replace history before reloading. Open the destination with the same
    // authenticated cookies without racing that reload on the original page.
    await pairingPage.close();
    const page = await context.newPage();
    const target = new URL(`/extensions/${release.pluginId}/details`, origin);
    target.search = new URLSearchParams({
      environmentId: scope.environmentId,
      projectId: scope.projectId,
    }).toString();
    // The mounted entry below proves readiness even if other assets are still loading.
    await page.goto(target.href, { waitUntil: "commit" });
    const entry = page.getByTestId("selected-project-entry");
    await entry.waitFor({ state: "attached" });
    for (const key of keys) {
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("dialog").getByRole("combobox").fill("lookup");
      await page.getByRole("option", { name: key, exact: true }).click();
      await entry.filter({ hasText: key }).waitFor();
      const url = new URL(page.url());
      if (
        url.pathname !== target.pathname ||
        url.searchParams.get("resultKey") !== key ||
        url.searchParams.has("threadId") ||
        url.searchParams.get("projectId") !== scope.projectId ||
        url.searchParams.get("environmentId") !== scope.environmentId ||
        (await entry.textContent()) !== key
      )
        throw new Error(`Unexpected project index destination for ${key}.`);
    }
  });
  if ((yield* env.shell()).threads.length !== 0)
    return yield* new ProjectIndexSearchError({ stage: "Search created a thread" });
  yield* Console.log("Authenticated Chromium opened both project index entries with zero threads.");
}).pipe(Effect.scoped);

if (import.meta.main) {
  Command.run(
    Command.make("check-project-index-search", {}, () => checkProjectIndexSearch),
    {
      version: "0.0.0",
    },
  ).pipe(
    Effect.provide([NodeServices.layer, FetchHttpClient.layer, SecureRandom.layerWebCrypto]),
    NodeRuntime.runMain,
  );
}

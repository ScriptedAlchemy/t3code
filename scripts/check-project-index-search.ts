#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BrowserFeatureSelection,
  FEATURE_SELECTION_PATH,
} from "@t3tools/plugin-api/browser-selection";
import { companionHostTarget } from "@t3tools/plugin-api/feature-installation";
import {
  ProjectIndex,
  projectIndexRead,
  projectWorkerDeclaration,
  projectWorkerIdentity,
  projectWorkerRelease,
} from "@t3tools/plugin-thread-context/project-search-metadata";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import { chromium } from "playwright-core";
import * as FeaturePluginInstaller from "../apps/server/src/plugins/FeaturePluginInstaller.ts";
import { companionResources, writeCompanion } from "./lib/pluginCompanion.ts";
import { artifactSha256 } from "./lib/plugin-artifact-staging.ts";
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
const decodeRead = Schema.decodeUnknownEffect(projectIndexRead.output);
const decodeIndex = Schema.decodeUnknownEffect(ProjectIndex);
const { pluginId, releaseId } = projectWorkerIdentity;

/** Every name contains the query, so a result from the wrong project would be visible. */
const query = "lookup";
const sources = {
  acme: ["lookupAlpha", "lookupBeta"],
  neighbor: ["lookupGamma"],
  edited: ["lookupBeta", "lookupDelta"],
} as const;
const allKeys = [...new Set(Object.values(sources).flat())];
const sourceText = (keys: ReadonlyArray<string>) =>
  keys.map((key, index) => `export const ${key} = ${index};\n`).join("");

/** Enables the emitted plugin as a verified companion. Only an installed plugin gets worker files. */
const installPlugin = Effect.fn("ProjectIndexSearch.installPlugin")(
  function* (temporary: string, stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const example = yield* path.fromFileUrl(
      new URL("../examples/plugin-thread-context/", import.meta.url),
    );
    const release = projectWorkerRelease(yield* companionHostTarget);
    const files = path.join(temporary, "files");
    const resources = path.join(files, companionResources(release));
    yield* fs.makeDirectory(resources, { recursive: true });
    for (const target of ["node", "web"])
      yield* fs.copy(path.join(example, "dist/federation", target), path.join(files, target));
    for (const { path: file } of projectWorkerDeclaration(yield* companionHostTarget).resources)
      yield* fs.copyFile(path.join(example, "resources", file), path.join(resources, file));
    const dist = path.join(temporary, "companion");
    const pin = yield* writeCompanion({ release, files, dist });
    const installer = yield* FeaturePluginInstaller.FeaturePluginInstaller.pipe(
      Effect.provide(FeaturePluginInstaller.layer(stateDir)),
    );
    yield* installer.enable(dist, pin);
  },
  Effect.provide([NodeServices.layer, NodeCrypto.layer]),
);

export const checkProjectIndexSearch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Worker files must sit under a real path; macOS links its temporary directory.
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-index-search-" }),
  );
  const baseDir = path.join(root, "env");
  const neighborRoot = path.join(root, "neighbor");
  yield* fs.makeDirectory(neighborRoot);
  yield* fs.writeFileString(path.join(neighborRoot, "source.ts"), sourceText(sources.neighbor));
  let acmeRoot = "";
  const env = yield* startEnvironment({
    baseDir,
    deviceHost: "127.0.0.1",
    // Even an empty selection variable makes the server ignore its installed plugins.
    serverEnv: { T3CODE_FEATURE_PLUGINS: undefined },
    // The environment clears its directory first, so the plugin is installed here.
    prepareWorkspace: Effect.fn("ProjectIndexSearch.prepareWorkspace")(function* (workspace) {
      acmeRoot = workspace;
      yield* fs.writeFileString(path.join(workspace, "source.ts"), sourceText(sources.acme));
      yield* installPlugin(path.join(root, "plugin"), path.join(baseDir, "userdata"));
    }),
  });
  if ((yield* env.shell()).threads.length !== 0)
    return yield* new ProjectIndexSearchError({ stage: "Expected an empty environment" });
  const neighborId = yield* env.createProject("neighbor", neighborRoot);
  const generation = yield* env.client["server.getConfig"]({}).pipe(
    Effect.map(({ featurePlugins }) => {
      const plugin = featurePlugins?.find((item) => item.pluginId === pluginId);
      return plugin?.available ? plugin.generation : undefined;
    }),
    Effect.repeat({ while: (value) => !value, schedule: Schedule.spaced("100 millis") }),
    Effect.timeout("30 seconds"),
    Effect.flatMap(Effect.fromNullishOr),
    Effect.mapError(
      (cause) => new ProjectIndexSearchError({ stage: "Project worker unavailable", cause }),
    ),
  );
  let reads = 0;
  const readIndex = Effect.fn("ProjectIndexSearch.readIndex")(function* (projectId: ProjectId) {
    const reply = yield* env.client["plugins.invoke"]({
      pluginId,
      releaseId,
      generation,
      requestId: `project-index-search-${reads++}`,
      operationId: projectIndexRead.localId,
      operationVersion: projectIndexRead.version,
      scope: { type: "project", environmentId: env.environmentId, projectId },
      input: {},
    });
    const { record } = yield* decodeRead(reply.value);
    return record && (yield* decodeIndex(record.value));
  });
  /** Waits for the digest of the file on disk, then requires exactly that file's exports. */
  const expectIndexed = Effect.fn("ProjectIndexSearch.expectIndexed")(function* (
    projectId: ProjectId,
    workspace: string,
    keys: ReadonlyArray<string>,
  ) {
    const sha256 = artifactSha256(yield* fs.readFile(path.join(workspace, "source.ts")));
    const index = yield* readIndex(projectId).pipe(
      Effect.repeat({
        while: (value) => value?.sha256 !== sha256,
        schedule: Schedule.spaced("100 millis"),
      }),
      Effect.timeout("30 seconds"),
      Effect.mapError(
        (cause) =>
          new ProjectIndexSearchError({ stage: `Waiting to index ${keys.join(", ")}`, cause }),
      ),
    );
    if (index?.file !== "source.ts" || index.keys.join() !== keys.join())
      return yield* new ProjectIndexSearchError({
        stage: `Expected ${keys.join(", ")} but indexed ${index?.keys.join(", ")}`,
      });
  });
  yield* expectIndexed(env.projectId, acmeRoot, sources.acme);
  yield* expectIndexed(neighborId, neighborRoot, sources.neighbor);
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
        T3CODE_FEATURE_PLUGINS: undefined,
      },
      forceKillAfter: "5 seconds",
    }),
    path.join(root, "web.log"),
  );
  const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  yield* http.get(new URL(FEATURE_SELECTION_PATH, origin)).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(BrowserFeatureSelection)),
    Effect.flatMap(({ plugins }) =>
      Effect.fromNullishOr(plugins.find(({ release }) => release.pluginId === pluginId)),
    ),
    Effect.flatMap(({ release }) => http.get(new URL(release.artifacts.web.entry, origin))),
    Effect.retry({ schedule: Schedule.spaced("250 millis") }),
    Effect.timeout("60 seconds"),
  );
  const pairing = new URL(yield* env.pairingUrl());
  const browser = yield* Effect.acquireRelease(
    browserStep("Launch Chromium", () => chromium.launch()),
    (browser) => Effect.promise(() => browser.close()),
  );
  const page = yield* browserStep("Pair the browser", async () => {
    const context = await browser.newContext();
    const pairingPage = await context.newPage();
    // A navigation error can include the single-use pairing token in its URL.
    await pairingPage.goto(origin + pairing.pathname + pairing.search + pairing.hash).catch(() => {
      throw new Error("Could not open the browser pairing page.");
    });
    await pairingPage
      .waitForURL((url) => url.origin === origin && url.pathname !== pairing.pathname)
      .catch(() => {
        throw new Error("The browser never finished pairing.");
      });
    // Pairing can replace history before reloading. Open the destination with the same
    // authenticated cookies without racing that reload on the original page.
    await pairingPage.close();
    return context.newPage();
  });
  const searchProject = async (projectId: ProjectId, keys: ReadonlyArray<string>) => {
    const target = new URL(`/extensions/${pluginId}/details`, origin);
    target.search = new URLSearchParams({
      environmentId: env.environmentId,
      projectId,
    }).toString();
    // The mounted entry below proves readiness even if other assets are still loading.
    await page.goto(target.href, { waitUntil: "commit" });
    const entry = page.getByTestId("selected-project-entry");
    await entry.waitFor({ state: "attached" });
    for (const key of keys) {
      await page.keyboard.press("ControlOrMeta+k");
      const dialog = page.getByRole("dialog");
      const option = (name: string) => dialog.getByRole("option", { name, exact: true });
      await dialog.getByRole("combobox").fill(query);
      // One source answers in one batch, so a visible hit means its other hits are listed too.
      await option(key).waitFor();
      for (const other of allKeys)
        if ((await option(other).count()) !== (keys.includes(other) ? 1 : 0))
          throw new Error(`Unexpected search results for ${other} beside ${key}.`);
      await option(key).click();
      await entry.filter({ hasText: key }).waitFor();
      const url = new URL(page.url());
      if (
        url.pathname !== target.pathname ||
        url.searchParams.get("resultKey") !== key ||
        url.searchParams.has("threadId") ||
        url.searchParams.get("projectId") !== projectId ||
        url.searchParams.get("environmentId") !== env.environmentId ||
        (await entry.textContent()) !== key
      )
        throw new Error(`Unexpected project index destination for ${key}.`);
    }
  };
  yield* browserStep("Search the first project", () => searchProject(env.projectId, sources.acme));
  yield* browserStep("Search the second project", () =>
    searchProject(neighborId, sources.neighbor),
  );

  // The worker watches the file, so an edit replaces this project's entries and no other's.
  const replacement = path.join(acmeRoot, "source.next");
  yield* fs.writeFileString(replacement, sourceText(sources.edited));
  yield* fs.rename(replacement, path.join(acmeRoot, "source.ts"));
  yield* expectIndexed(env.projectId, acmeRoot, sources.edited);
  yield* expectIndexed(neighborId, neighborRoot, sources.neighbor);
  yield* browserStep("Search the edited project", () =>
    searchProject(env.projectId, sources.edited),
  );
  if ((yield* env.shell()).threads.length !== 0)
    return yield* new ProjectIndexSearchError({ stage: "Search created a thread" });
  yield* Console.log(
    "Authenticated Chromium searched two projects indexed from their own source files, followed an edit, and created no thread.",
  );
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

// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- standalone script with no Effect runtime: spawns the packaged app, prints progress, uses plain deadlines
// Launches a packaged desktop app against a seeded T3 home, opens a thread, and checks its
// messages render. Release jobs run it so a build whose backend or bundle cannot start fails
// before it is published.
import * as NodeChildProcess from "node:child_process";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  chromium,
  type Browser,
  type Page,
  type Response as BrowserResponse,
} from "playwright-core";
import {
  transactionIdentity,
  transactionDomain,
} from "@t3tools/plugin-thread-context/transaction-metadata";
import {
  scoringIdentity,
  scoringModelSelection,
} from "@t3tools/plugin-thread-context/scoring-metadata";
import { indexIdentity, indexHelper } from "@t3tools/plugin-index-progress/metadata";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import { serveIndexArtifacts } from "../packages/plugin-index-progress/scripts/artifacts.ts";
import { readFeatureIndexSmokeEvidence } from "./lib/featureIndexSmokeEvidence.ts";
import { runFeatureCompositionSmoke } from "./lib/featureCompositionSmoke.ts";
import { runFollowWorkspaceSmoke } from "./lib/followWorkspaceSmoke.ts";
import { runFeaturePolicyLifecycleSmoke } from "./lib/featurePolicyLifecycleSmoke.ts";

import {
  acquireContextNotesArtifacts,
  acquireContextPolicyArtifacts,
  acquireThreadContinuationArtifacts,
  acquireThreadRoutingArtifacts,
  serveThreadContextArtifacts,
  serveTransactionArtifacts,
  serveScoringArtifacts,
} from "../packages/plugin-thread-context/scripts/artifacts.ts";
import {
  serveScoringModel,
  scoringFixtureReply,
} from "../packages/plugin-thread-context/scripts/scoring-model.ts";
import { featurePluginSmokeSelection } from "./feature-plugin-smoke-selection.ts";
import { readFeatureTransactionSmokeEvidence } from "./lib/featureTransactionSmokeEvidence.ts";
import {
  readFeatureScoringSmokeEvidence,
  type FeatureScoringSmokeSeed,
} from "./lib/featureScoringSmokeEvidence.ts";

import { serveFixtureArtifacts } from "../packages/provider-fixture/scripts/artifacts.ts";
import { packagedProviderSelection } from "./provider-plugin-smoke-selection.ts";

// A snapshot from an older build on purpose: the packaged server must migrate it forward, as it
// does for every upgrading user. It holds one project and two threads, nothing else.
const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const STEP_TIMEOUT_MS = 60_000;

const acquireCompositionArtifacts = Effect.gen(function* () {
  const [notes, policy, routing, continuation] = yield* Effect.all(
    [
      acquireContextNotesArtifacts(0),
      acquireContextPolicyArtifacts(0),
      acquireThreadRoutingArtifacts(0),
      acquireThreadContinuationArtifacts(0),
    ],
    { concurrency: "unbounded" },
  );
  return {
    contextNotesNodeEntry: notes.entry,
    contextPolicyNodeEntry: policy.entry,
    threadRoutingNodeEntry: routing.entry,
    threadContinuationNodeEntry: continuation.entry,
  };
});

/** This runner owns the Promise lifetime; each artifact server remains scoped. */
async function serveCompositionArtifacts() {
  const scope = await Effect.runPromise(Scope.make());
  try {
    const entries = await Effect.runPromise(
      acquireCompositionArtifacts.pipe(Scope.provide(scope), Effect.provide(NodeServices.layer)),
    );
    return { ...entries, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(cause)));
    throw cause;
  }
}

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
    app: { type: "string" },
    "artifacts-dir": { type: "string" },
    "federated-grok": { type: "boolean", default: false },
    "grok-server-unavailable": { type: "boolean", default: false },
    "federated-provider-fixture": { type: "boolean", default: false },
    "provider-release-mismatch": { type: "boolean", default: false },
    "composer-plugins": { type: "boolean", default: false },
    "follow-plugin": { type: "boolean", default: false },
    "feature-plugins": { type: "boolean", default: false },
    "feature-transaction-smoke": { type: "boolean", default: false },
    "feature-scoring-smoke": { type: "boolean", default: false },
    "feature-index-smoke": { type: "boolean", default: false },
    "feature-composition-smoke": { type: "boolean", default: false },
    "feature-policy-lifecycle-smoke": { type: "boolean", default: false },
    "feature-server-unavailable": { type: "boolean", default: false },
    "feature-release-mismatch": { type: "boolean", default: false },
  },
});
const executableOption = values.executable;
if (!executableOption)
  throw new Error(
    "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--artifacts-dir <dir>] [--federated-grok [--grok-server-unavailable] | --federated-provider-fixture [--provider-release-mismatch]]",
  );
const executable = executableOption;
const checksFixture = values["federated-provider-fixture"];
const checksFederation = values["federated-grok"] || checksFixture;
const checksFollow = values["follow-plugin"];
const checksPolicyLifecycle = values["feature-policy-lifecycle-smoke"];
const checksComposition = values["feature-composition-smoke"] || checksPolicyLifecycle;
const checksComposer = values["composer-plugins"] || checksComposition;
const checksTransaction = values["feature-transaction-smoke"];
const checksScoring = values["feature-scoring-smoke"];
const checksIndex = values["feature-index-smoke"] || checksComposition;
const platform = Effect.runSync(HostProcess.Platform);
const checksFeature =
  values["feature-plugins"] || checksTransaction || checksScoring || checksIndex;
if (checksFeature && !checksFederation) {
  throw new Error("--feature-plugins requires a packaged provider scenario.");
}
if (
  (values["feature-server-unavailable"] || values["feature-release-mismatch"]) &&
  !checksFeature
) {
  throw new Error("Feature compatibility scenarios require --feature-plugins.");
}
if (
  (checksTransaction || checksScoring || checksIndex) &&
  (values["feature-server-unavailable"] || values["feature-release-mismatch"])
) {
  throw new Error("Feature transaction, scoring and index smoke checks require matching releases.");
}
if (checksComposer && !checksFederation) {
  throw new Error("--composer-plugins requires a packaged provider scenario.");
}
if (checksFollow && (!checksFixture || values["provider-release-mismatch"])) {
  throw new Error("--follow-plugin requires the matching packaged provider fixture.");
}
if (checksFederation && values.app) {
  throw new Error("The federation check requires a packaged executable without --app.");
}
if (values["grok-server-unavailable"] && !values["federated-grok"]) {
  throw new Error("--grok-server-unavailable requires --federated-grok.");
}
if (values["provider-release-mismatch"] && !checksFixture) {
  throw new Error("--provider-release-mismatch requires --federated-provider-fixture.");
}
if (values["federated-grok"] && checksFixture) {
  throw new Error("Select one provider scenario per packaged launch.");
}
if (checksComposition && (!checksFixture || checksTransaction || checksScoring)) {
  throw new Error(
    "--feature-composition-smoke requires --federated-provider-fixture without the transaction/scoring smoke flags.",
  );
}
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

async function readComposerLayout(page: Page, itemTestId: string) {
  const layout = await page.waitForFunction((targetId) => {
    const footer = document.querySelector('[data-chat-composer-footer="true"]');
    const target = document.querySelector(`[data-testid="${targetId}"]`);
    if (!(footer instanceof HTMLElement) || !(target instanceof HTMLElement)) return false;
    const items = Array.from(
      footer.querySelectorAll(
        '[data-testid="federated-thread-context-item"], [data-testid="federated-transaction-item"], [data-testid="federated-scoring-item"], [data-testid="federated-index-item"]',
      ),
    ).filter((item) => item.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
    const elements = [
      ...Array.from(footer.querySelectorAll("button")).filter(
        (button) =>
          !items.some((item) => item.contains(button)) &&
          button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      ),
      ...items,
    ];
    const bounds = elements.map((element) => {
      const rect = element.getBoundingClientRect();
      return {
        label: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      };
    });
    const overlaps = bounds.some((left, index) =>
      bounds
        .slice(index + 1)
        .some(
          (right) =>
            Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x) > 1 &&
            Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y) > 1,
        ),
    );
    const footerBounds = footer.getBoundingClientRect();
    const contained = items.every((item) => {
      const rect = item.getBoundingClientRect();
      return rect.left >= footerBounds.left - 1 && rect.right <= footerBounds.right + 1;
    });
    return !overlaps && contained ? { bounds, controlsDoNotOverlap: true } : false;
  }, itemTestId);
  try {
    return await layout.jsonValue();
  } finally {
    await layout.dispose();
  }
}

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-launch-"));
const t3Home = NodePath.join(home, "t3");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
const seededAccounts = {
  cursor: {
    driver: "cursor",
    displayName: "Grok Build work",
    enabled: false,
    config: { customModels: [] },
  },
  federation_fixture_work: {
    driver: "federationFixture",
    displayName: "Fixture work",
    enabled: true,
    config: {
      endpoint:
        checksComposition || checksFollow ? "fixture://conformance" : "fixture://saved-endpoint",
      model: "saved-model",
      note: "Keep this account across plugin restarts.",
    },
  },
};
if (checksFederation) {
  NodeFS.writeFileSync(
    NodePath.join(t3Home, "userdata/settings.json"),
    JSON.stringify({
      providerInstances: seededAccounts,
      ...(checksPolicyLifecycle ? { continueThreadsAfterServerUpdate: false } : {}),
    }),
  );
}

// Packaged builds turn off Electron's Node inspector fuse, so Playwright's `_electron.launch`
// (which attaches through `--inspect`) never connects. Chromium's DevTools port still works.
const waitForDevToolsEndpoint = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    const cleanup = () => {
      clearTimeout(timer);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match?.[1]) {
        cleanup();
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`The app exited (code ${code}, signal ${signal}) before DevTools opened.`));
    };
    const onError = (cause: Error) => {
      cleanup();
      reject(cause);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`DevTools did not open within ${STEP_TIMEOUT_MS}ms.`));
    }, STEP_TIMEOUT_MS);
    child.stderr?.pipe(process.stderr, { end: false });
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });

let step = "launching the app";
let child: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;
let fixtureArtifacts: Awaited<ReturnType<typeof serveFixtureArtifacts>> | undefined;
let featureArtifacts: Awaited<ReturnType<typeof serveThreadContextArtifacts>> | undefined;
let transactionArtifacts: Awaited<ReturnType<typeof serveTransactionArtifacts>> | undefined;
let scoringArtifacts: Awaited<ReturnType<typeof serveScoringArtifacts>> | undefined;
let scoringModel: Awaited<ReturnType<typeof serveScoringModel>> | undefined;
let scoringSeed: FeatureScoringSmokeSeed | undefined;
let indexArtifacts: Awaited<ReturnType<typeof serveIndexArtifacts>> | undefined;
let compositionArtifacts: Awaited<ReturnType<typeof serveCompositionArtifacts>> | undefined;
let indexResource:
  | { readonly root: string; readonly file: string; readonly sha256: string }
  | undefined;
const rendererErrors: string[] = [];
async function launchPackagedApp(routingAvailable = true) {
  const launched = NodeChildProcess.spawn(
    executable,
    [
      ...(values.app ? [NodePath.resolve(values.app)] : []),
      // Linux CI runners do not allow the Chromium sandbox's user namespaces.
      "--no-sandbox",
      "--remote-debugging-port=0",
    ],
    {
      stdio: ["ignore", "inherit", "pipe"],
      // HOME stays real: on macOS a fake HOME has no login keychain, and safeStorage blocks the
      // main process on a keychain dialog. macOS keeps its Electron profile in the runner's HOME.
      env: {
        ...process.env,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local/share"),
        T3CODE_HOME: t3Home,
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
        ...(checksIndex
          ? { T3CODE_PLUGIN_RESOURCE_ROOT: NodePath.join(home, "unavailable-resource-root") }
          : {}),
        T3CODE_FEATURE_PLUGINS: JSON.stringify(
          checksFeature
            ? featurePluginSmokeSelection(
                values["feature-server-unavailable"]
                  ? "http://127.0.0.1:3103/missing.json"
                  : featureArtifacts?.entry,
                {
                  mismatch: values["feature-release-mismatch"],
                  transaction: checksTransaction,
                  scoring: checksScoring,
                  index: checksIndex,
                  composition: checksComposition,
                  ...(transactionArtifacts === undefined
                    ? {}
                    : { transactionNodeEntry: transactionArtifacts.entry }),
                  ...(scoringArtifacts === undefined
                    ? {}
                    : { scoringNodeEntry: scoringArtifacts.entry }),
                  ...(indexArtifacts === undefined ? {} : { indexNodeEntry: indexArtifacts.entry }),
                  ...(compositionArtifacts === undefined
                    ? {}
                    : {
                        contextNotesNodeEntry: compositionArtifacts.contextNotesNodeEntry,
                        contextPolicyNodeEntry: compositionArtifacts.contextPolicyNodeEntry,
                        threadRoutingNodeEntry: routingAvailable
                          ? compositionArtifacts.threadRoutingNodeEntry
                          : new URL(
                              "missing-lifecycle.json",
                              compositionArtifacts.threadRoutingNodeEntry,
                            ).href,
                        threadContinuationNodeEntry:
                          compositionArtifacts.threadContinuationNodeEntry,
                      }),
                },
              )
            : { format: 1, plugins: [] },
        ),
        ...(checksFederation
          ? {
              T3CODE_PROVIDER_PLUGINS: JSON.stringify(
                packagedProviderSelection({
                  grokUnavailable: values["grok-server-unavailable"],
                  fixtureMismatch: values["provider-release-mismatch"],
                }),
              ),
            }
          : {}),
      },
    },
  );
  child = launched;
  const endpoint = await waitForDevToolsEndpoint(launched);
  browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
  // A backend that never starts leaves no window, or only the "could not start" window, so the
  // thread wait below fails either way and its screenshot shows the startup error.
  step = "waiting for the first window";
  const context = browser.contexts()[0];
  if (!context) throw new Error("The app exposed no browser context over DevTools.");
  const page =
    context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));
  if (checksFederation) {
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    page.on("pageerror", (error) => rendererErrors.push(error.stack ?? error.message));
    page.on("console", (message) => {
      if (message.type() === "error") rendererErrors.push(message.text());
    });
  }
  return page;
}

async function closePackagedApp() {
  await browser?.close().catch(() => {});
  browser = undefined;
  const running = child;
  child = undefined;
  if (running?.pid !== undefined && running.exitCode === null && running.signalCode === null) {
    const exited = new Promise<void>((resolve) => running.once("exit", () => resolve()));
    running.kill("SIGTERM");
    await Promise.race([exited, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    if (running.exitCode === null && running.signalCode === null) {
      running.kill("SIGKILL");
      await exited;
    }
  }
}

const decodeLifecycleRuntime = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, startedAt: Schema.String })),
);

const waitForLifecycleRuntime = (previous?: { readonly pid: number; readonly startedAt: string }) =>
  new Promise<ReturnType<typeof decodeLifecycleRuntime>>((resolve, reject) => {
    const directory = NodePath.join(t3Home, "userdata");
    let watcher: NodeFS.FSWatcher | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      watcher?.close();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("The relaunched backend did not publish a fresh runtime record."));
    }, STEP_TIMEOUT_MS);
    const inspect = () => {
      try {
        const runtime = decodeLifecycleRuntime(
          NodeFS.readFileSync(NodePath.join(directory, "server-runtime.json"), "utf8"),
        );
        if (
          previous !== undefined &&
          runtime.pid === previous.pid &&
          runtime.startedAt === previous.startedAt
        )
          return;
        cleanup();
        resolve(runtime);
      } catch (cause) {
        if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
        cleanup();
        reject(cause);
      }
    };
    // The renderer may expose cached threads before its new backend is ready. Install the
    // watch before reading so an atomic runtime-record replacement cannot be missed.
    watcher = NodeFS.watch(directory, (_event, filename) => {
      if (filename === null || filename.toString() === "server-runtime.json") inspect();
    });
    watcher.once("error", (cause) => {
      cleanup();
      reject(cause);
    });
    inspect();
  });

try {
  if (checksFederation) fixtureArtifacts = await serveFixtureArtifacts(3102);
  if (checksFeature) featureArtifacts = await serveThreadContextArtifacts(3103);
  if (checksTransaction) transactionArtifacts = await serveTransactionArtifacts(3104);
  if (checksComposition) compositionArtifacts = await serveCompositionArtifacts();
  if (checksIndex) {
    indexArtifacts = await serveIndexArtifacts(3107);
    const executableDirectory = NodePath.dirname(NodeFS.realpathSync(executable));
    const root = NodePath.join(
      executableDirectory,
      ...(platform === "darwin" ? ["..", "Resources"] : ["resources"]),
      "plugin-resources",
    );
    const file = NodePath.join(
      root,
      featureResourceDirectory(indexIdentity.pluginId, indexIdentity.releaseId),
      indexHelper.path,
    );
    const sha256 = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
    NodeAssert.equal(sha256, indexHelper.sha256);
    NodeAssert.equal(file.includes(".asar/"), false);
    indexResource = { root, file, sha256 };
  }
  if (checksScoring) {
    scoringArtifacts = await serveScoringArtifacts(3105);
    scoringModel = await serveScoringModel(3106);
    NodeFS.writeFileSync(
      NodePath.join(t3Home, "userdata/settings.json"),
      JSON.stringify({
        providerInstances: seededAccounts,
        textGenerators: {
          [scoringModelSelection.instanceId]: {
            kind: "openaiCompatible",
            baseUrl: scoringModel.baseUrl,
            apiKey: "",
            enabled: true,
          },
        },
      }),
    );
    const seedOutput = NodePath.join(home, "feature-scoring-seed.json");
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        NodePath.join(import.meta.dirname, "../apps/server/scripts/seed-feature-scoring-smoke.ts"),
        "--database",
        NodePath.join(t3Home, "userdata/statev2.sqlite"),
        "--output",
        seedOutput,
      ],
      { stdio: ["ignore", "inherit", "inherit"], timeout: STEP_TIMEOUT_MS },
    );
    scoringSeed = JSON.parse(NodeFS.readFileSync(seedOutput, "utf8")) as FeatureScoringSmokeSeed;
  }
  let page = await launchPackagedApp();
  try {
    step = `finding "${THREAD_TITLE}" in the sidebar`;
    const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
    await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
    step = "opening the thread";
    await thread.click();
    await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });

    if (checksFederation) {
      const providerName = checksFixture ? "fixture" : "grok";
      const providerLabel = checksFixture ? "Federation fixture" : "Grok Build";
      const accountName = checksFixture ? "Fixture work" : "Grok Build work";
      const accountId = checksFixture ? "federation_fixture_work" : "cursor";
      const expectedAvailable = checksFixture
        ? !values["provider-release-mismatch"]
        : !values["grok-server-unavailable"];
      // The mismatch case deliberately runs valid server v2 while the browser has valid v1.
      const expectedServerAvailable = checksFixture || !values["grok-server-unavailable"];
      const artifactBase = `t3code://app/federation/${providerName}/`;
      const manifestUrl = `${artifactBase}mf-manifest.json`;
      const responses = new Map<string, BrowserResponse>();
      const failedRequests: string[] = [];
      // Attach before a fresh document starts; the initial window may load before CDP connects.
      page.on("response", (response) => {
        if (response.url().startsWith("t3code://app/federation/"))
          responses.set(response.url(), response);
      });
      page.on("requestfailed", (request) => {
        if (request.url().startsWith("t3code://app/federation/")) {
          failedRequests.push(`${request.url()}: ${request.failure()?.errorText}`);
        }
      });
      step = "reloading the packaged renderer through t3code://app";
      const documentResponse = await page.reload({
        waitUntil: "domcontentloaded",
        timeout: STEP_TIMEOUT_MS,
      });
      await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
      if (!page.url().startsWith("t3code://app/")) {
        throw new Error(`Expected the production desktop protocol, received ${page.url()}.`);
      }
      const policy = documentResponse?.headers()["content-security-policy"] ?? "";
      const scriptPolicy = policy
        .split(";")
        .map((directive) => directive.trim())
        .find((directive) => directive.startsWith("script-src "));
      if (!scriptPolicy?.includes("'self'") || scriptPolicy.includes("'unsafe-eval'")) {
        throw new Error("The packaged document did not retain the desktop script policy.");
      }
      const requireResponse = async (url: string) => {
        const response = responses.get(url);
        if (!response) throw new Error(`The packaged renderer did not request ${url}.`);
        const failure = await response.finished();
        if (failure || !response.ok()) {
          throw new Error(`Packaged federation asset failed: ${url} (${response.status()}).`, {
            cause: failure,
          });
        }
        return response;
      };
      step = "verifying the packaged manifest, remote entry, and exposed chunks";
      const manifest = (await (await requireResponse(manifestUrl)).json()) as {
        metaData: { remoteEntry: { path: string; name: string } };
        exposes: Array<{ path: string; assets: { js: { sync: string[] } } }>;
      };
      const expose = checksFixture ? "./provider" : "./plugin";
      const provider = manifest.exposes.find((item) => item.path === expose);
      if (!provider?.assets.js.sync.length) {
        throw new Error(`The packaged ${providerName} manifest has no exposed plugin chunks.`);
      }
      const assets = [
        manifest.metaData.remoteEntry.path + manifest.metaData.remoteEntry.name,
        ...provider.assets.js.sync,
      ].map((asset) => new URL(asset, manifestUrl).href);
      for (const asset of assets) {
        if (!asset.startsWith(artifactBase)) {
          throw new Error(`The plugin artifact escaped the desktop application origin: ${asset}.`);
        }
        await requireResponse(asset);
      }

      if (checksFollow) {
        await runFollowWorkspaceSmoke({
          page,
          t3Home,
          artifactsDir,
          onStep: (current) => {
            step = current;
          },
        });
        step = "verifying the packaged Follow UI artifacts and CSS";
        const followManifestUrl = "t3code://app/federation/follow/mf-manifest.json";
        const followManifest = (await (await requireResponse(followManifestUrl)).json()) as {
          metaData: { remoteEntry: { path: string; name: string } };
          exposes: Array<{
            path: string;
            assets: { js: { sync: string[] }; css: { sync: string[] } };
          }>;
        };
        const followUi = followManifest.exposes.find((entry) => entry.path === "./ui");
        NodeAssert.ok(followUi?.assets.js.sync.length, "Follow must load its emitted UI chunks.");
        NodeAssert.ok(followUi.assets.css.sync.length, "Follow must load its own CSS.");
        for (const asset of [
          followManifest.metaData.remoteEntry.path + followManifest.metaData.remoteEntry.name,
          ...followUi.assets.js.sync,
          ...followUi.assets.css.sync,
        ]) {
          const url = new URL(asset, followManifestUrl).href;
          NodeAssert.ok(
            url.startsWith("t3code://app/federation/follow/"),
            `The Follow artifact must stay under the packaged Follow base: ${url}`,
          );
          await requireResponse(url);
        }
        console.log(
          "Packaged Follow passed: emitted UI, provider work, pause/pin/resume and explicit draft attachment.",
        );
      }

      if (checksComposer) {
        step = "verifying the independent composer UI artifacts and CSS";
        const uiAssets: string[] = [];
        for (const name of ["composer-layout", "draft-action"]) {
          const uiManifestUrl = `t3code://app/federation/${name}/mf-manifest.json`;
          const uiManifest = (await (await requireResponse(uiManifestUrl)).json()) as {
            metaData: { remoteEntry: { path: string; name: string } };
            exposes: Array<{
              path: string;
              assets: { js: { sync: string[] }; css: { sync: string[] } };
            }>;
          };
          const ui = uiManifest.exposes.find((entry) => entry.path === "./ui");
          NodeAssert.ok(ui?.assets.js.sync.length, `${name} must expose real UI chunks.`);
          if (name === "composer-layout")
            NodeAssert.ok(ui.assets.css.sync.length, "The layout must deliver its own CSS.");
          const emitted = [
            uiManifest.metaData.remoteEntry.path + uiManifest.metaData.remoteEntry.name,
            ...ui.assets.js.sync,
            ...ui.assets.css.sync,
          ].map((asset) => new URL(asset, uiManifestUrl).href);
          for (const asset of emitted) {
            NodeAssert.ok(asset.startsWith(`t3code://app/federation/${name}/`));
            await requireResponse(asset);
          }
          uiAssets.push(uiManifestUrl, ...emitted);
        }
        const editor = page.getByTestId("composer-editor");
        const layout = page.getByTestId("federated-composer-layout");
        const compact = page.getByTestId("federated-composer-compact");
        const action = page.getByRole("button", { name: "Insert fixture draft", exact: true });
        const submit = page.getByRole("button", { name: "Submit message", exact: true });
        await layout.waitFor({ state: "visible" });
        await compact.waitFor({ state: "visible" });
        NodeAssert.equal(
          await layout.evaluate((element) =>
            getComputedStyle(element).getPropertyValue("--t3-composer-layout-loaded").trim(),
          ),
          "1",
        );
        NodeFS.mkdirSync(artifactsDir, { recursive: true });
        await page.screenshot({ path: NodePath.join(artifactsDir, "composer-before.png") });
        step = "editing the real host draft through the federated action";
        await action.click();
        await page
          .getByTestId("federated-composer-summary")
          .filter({ hasText: "22 characters" })
          .waitFor();
        NodeAssert.ok((await editor.textContent())?.includes("Federated draft action"));

        step = "retaining an attachment and rejecting a plugin validation marker";
        await editor.click();
        await editor.evaluate((element) => {
          const bytes = Uint8Array.from(
            atob(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
            ),
            (char) => char.charCodeAt(0),
          );
          const clipboardData = new DataTransfer();
          clipboardData.items.add(new File([bytes], "retained.png", { type: "image/png" }));
          element.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
          );
        });
        const image = page.getByRole("img", { name: "retained.png", exact: true });
        await image.waitFor({ state: "visible" });
        await editor.press("End");
        await page.keyboard.insertText(" [fixture-block]");
        await submit.click();
        const rejection = page.getByText(
          "Remove [fixture-block] before sending this fixture draft.",
          { exact: true },
        );
        await rejection.waitFor({ state: "visible" });
        await editor.press("End");
        await page.keyboard.insertText(" keyboard");
        await rejection.waitFor({ state: "hidden" });
        await editor.press("Enter");
        await rejection.waitFor({ state: "visible" });
        NodeAssert.ok((await editor.textContent())?.includes("[fixture-block]"));
        await page.screenshot({ path: NodePath.join(artifactsDir, "composer-composed.png") });

        step = "recovering a failed remote view without losing the draft or attachment";
        const retainedDraft = await editor.textContent();
        await editor.press("End");
        await page.keyboard.insertText(" [fixture-crash]");
        await layout.waitFor({ state: "detached" });
        await compact.waitFor({ state: "visible" });
        await image.waitFor({ state: "visible" });
        await action.waitFor({ state: "visible" });
        NodeAssert.ok((await editor.textContent())?.includes(retainedDraft ?? ""));
        await submit.click();
        await rejection.waitFor({ state: "visible" });
        await page.screenshot({ path: NodePath.join(artifactsDir, "composer-recovered.png") });
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "composer-plugins.json"),
          JSON.stringify(
            {
              assets: uiAssets,
              scriptPolicy,
              independentRemotes: 2,
              sharedHostDraft: true,
              typedValidation: ["button", "keyboard", "after-view-failure"],
              retainedAttachment: "retained.png",
              retainedDraft,
              primaryControlsRetained: await submit.isVisible(),
              expectedOutcome: true,
            },
            null,
            2,
          ),
        );
        console.log(
          "Packaged composer UI check passed: independent layout/action artifacts, CSS, validation, and retained draft/attachment verified.",
        );
      }

      if (checksFeature) {
        step = "verifying the paired feature artifact and authenticated thread query";
        const featureManifestUrl = "t3code://app/federation/thread-context/mf-manifest.json";
        const manifest = (await (await requireResponse(featureManifestUrl)).json()) as {
          metaData: { remoteEntry: { path: string; name: string } };
          exposes: Array<{
            path: string;
            assets: { js: { sync: string[] }; css: { sync: string[] } };
          }>;
        };
        const featureUi = manifest.exposes.find((entry) => entry.path === "./ui");
        NodeAssert.ok(
          featureUi?.assets.js.sync.length,
          "The feature must load its emitted UI chunks.",
        );
        NodeAssert.ok(featureUi.assets.css.sync.length, "The feature must load its emitted CSS.");
        const featureAssets = [
          manifest.metaData.remoteEntry.path + manifest.metaData.remoteEntry.name,
          ...featureUi.assets.js.sync,
          ...featureUi.assets.css.sync,
        ].map((asset) => new URL(asset, featureManifestUrl).href);
        for (const asset of featureAssets) {
          NodeAssert.ok(asset.startsWith("t3code://app/federation/thread-context/"));
          await requireResponse(asset);
        }
        const action = page.getByTestId("federated-thread-context");
        const editor = page.getByTestId("composer-editor");
        await action.waitFor({ state: "visible" });
        const expectedAvailable =
          !values["feature-server-unavailable"] && !values["feature-release-mismatch"];
        const before = await editor.textContent();
        NodeFS.mkdirSync(artifactsDir, { recursive: true });
        await page.screenshot({ path: NodePath.join(artifactsDir, "feature-before.png") });
        if (expectedAvailable) {
          NodeAssert.equal(await action.isEnabled(), true);
          await action.click();
          await page
            .getByTestId("federated-thread-context-status")
            .filter({ hasText: "Thread context inserted." })
            .waitFor();
          NodeAssert.ok((await editor.textContent())?.includes(`Thread: ${THREAD_TITLE}`));
          NodeAssert.ok((await editor.textContent())?.includes("Project: "));
          if (before) NodeAssert.ok((await editor.textContent())?.includes(before));
        } else {
          NodeAssert.equal(await action.isDisabled(), true);
          // Incompatible is advertised only after the server admits a live generation;
          // a broken v2 artifact must not pass by merely disabling the feature.
          const expectedStatus = values["feature-server-unavailable"]
            ? "Thread context is unavailable for this environment."
            : "Thread context needs a matching plugin release on this environment.";
          const status = page.getByTestId("federated-thread-context-status");
          await status.filter({ hasText: expectedStatus }).waitFor();
          NodeAssert.equal(await status.textContent(), expectedStatus);
          NodeAssert.equal(await editor.textContent(), before);
        }
        const layoutEvidence = await readComposerLayout(page, "federated-thread-context-item");
        await page.screenshot({ path: NodePath.join(artifactsDir, "feature-after.png") });
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-operation.json"),
          JSON.stringify(
            {
              assets: [featureManifestUrl, ...featureAssets],
              expectedAvailable,
              server: values["feature-server-unavailable"]
                ? "unavailable"
                : values["feature-release-mismatch"]
                  ? "release-mismatch"
                  : "matching",
              canonicalThreadTitle: THREAD_TITLE,
              authenticatedReadReachedServer: expectedAvailable,
              primaryControlsRetained: await page
                .getByRole("button", { name: "Submit message", exact: true })
                .isVisible(),
              existingDraftRetained: true,
              layout: layoutEvidence,
            },
            null,
            2,
          ),
        );
        console.log(
          `Packaged feature check passed: ${expectedAvailable ? "federated UI invoked the scoped Node query" : "incompatible server remained unavailable"}.`,
        );
      }

      if (checksTransaction) {
        step = "verifying the emitted transaction UI and its durable task result";
        const manifestUrl = "t3code://app/federation/transaction-fixture/mf-manifest.json";
        const manifest = (await (await requireResponse(manifestUrl)).json()) as {
          metaData: { remoteEntry: { path: string; name: string } };
          exposes: Array<{
            path: string;
            assets: { js: { sync: string[] }; css: { sync: string[] } };
          }>;
        };
        const contribution = manifest.exposes.find((entry) => entry.path === "./transaction");
        NodeAssert.ok(contribution?.assets.js.sync.length);
        NodeAssert.ok(contribution.assets.css.sync.length);
        const assets = [
          manifest.metaData.remoteEntry.path + manifest.metaData.remoteEntry.name,
          ...contribution.assets.js.sync,
          ...contribution.assets.css.sync,
        ].map((asset) => new URL(asset, manifestUrl).href);
        for (const asset of assets) {
          NodeAssert.ok(asset.startsWith("t3code://app/federation/transaction-fixture/"));
          await requireResponse(asset);
        }
        const action = page.getByRole("button", { name: "Publish fixture notice", exact: true });
        const editor = page.getByTestId("composer-editor");
        await action.waitFor({ state: "visible" });
        NodeAssert.equal(await action.isEnabled(), true);
        const before = await editor.textContent();
        NodeAssert.ok(before?.trim(), "The transaction must preserve an existing composer draft.");
        await readComposerLayout(page, "federated-transaction-item");
        await action.scrollIntoViewIfNeeded();
        await page.screenshot({ path: NodePath.join(artifactsDir, "transaction-before.png") });
        await action.click();
        await page
          .getByTestId("federated-transaction-status")
          .filter({ hasText: "Notice 1 published." })
          .waitFor();
        await page.getByText("Transaction 1 committed", { exact: true }).waitFor();
        const completedNotice = page.getByText("Transaction 1 completed", { exact: true });
        await completedNotice.waitFor();
        NodeAssert.equal(await editor.textContent(), before);
        if (checksComposer) {
          await page
            .getByRole("img", { name: "retained.png", exact: true })
            .waitFor({ state: "visible" });
        }
        const durable = readFeatureTransactionSmokeEvidence(
          NodePath.join(t3Home, "userdata/statev2.sqlite"),
          transactionIdentity.pluginId,
          transactionDomain.localId,
        );
        const layout = await readComposerLayout(page, "federated-transaction-item");
        const primaryControlsRetained = await page
          .getByRole("button", { name: "Submit message", exact: true })
          .isVisible();
        NodeAssert.equal(primaryControlsRetained, true);
        await completedNotice.scrollIntoViewIfNeeded();
        await page.screenshot({ path: NodePath.join(artifactsDir, "transaction-after.png") });
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-transaction.json"),
          JSON.stringify(
            {
              identity: transactionIdentity,
              assets: [manifestUrl, ...assets],
              existingDraftRetained: true,
              attachmentRetained: checksComposer,
              primaryControlsRetained,
              layout,
              durable,
            },
            null,
            2,
          ),
        );
        console.log(
          "Packaged transaction check passed: emitted UI committed attributed notices, one command, and one successful durable task while retaining the draft.",
        );
      }

      if (checksScoring) {
        step = "reading the checkpoint score from the emitted UI and production worker";
        NodeAssert.ok(scoringModel);
        NodeAssert.ok(scoringSeed);
        const manifestUrl = "t3code://app/federation/result-scoring-fixture/mf-manifest.json";
        const manifest = (await (await requireResponse(manifestUrl)).json()) as {
          metaData: { remoteEntry: { path: string; name: string } };
          exposes: Array<{
            path: string;
            assets: { js: { sync: string[] }; css: { sync: string[] } };
          }>;
        };
        const contribution = manifest.exposes.find((entry) => entry.path === "./scoring");
        NodeAssert.ok(contribution?.assets.js.sync.length);
        NodeAssert.ok(contribution.assets.css.sync.length);
        const assets = [
          manifest.metaData.remoteEntry.path + manifest.metaData.remoteEntry.name,
          ...contribution.assets.js.sync,
          ...contribution.assets.css.sync,
        ].map((asset) => new URL(asset, manifestUrl).href);
        for (const asset of assets) {
          NodeAssert.ok(asset.startsWith("t3code://app/federation/result-scoring-fixture/"));
          await requireResponse(asset);
        }
        const action = page.getByRole("button", { name: "Read fixture score", exact: true });
        const editor = page.getByTestId("composer-editor");
        await action.waitFor({ state: "visible" });
        NodeAssert.equal(await action.isEnabled(), true);
        const before = await editor.textContent();
        NodeAssert.ok(before?.trim());
        await readComposerLayout(page, "federated-scoring-item");
        await action.scrollIntoViewIfNeeded();
        await page.screenshot({ path: NodePath.join(artifactsDir, "scoring-before.png") });
        await page
          .getByText(`Result scored: ${scoringFixtureReply.score}/100`, { exact: true })
          .waitFor();
        await action.click();
        await page
          .getByTestId("federated-scoring-status")
          .filter({
            hasText: `Score ${scoringFixtureReply.score}/100: ${scoringFixtureReply.summary}`,
          })
          .waitFor();
        NodeAssert.equal(await editor.textContent(), before);
        const requests = scoringModel.requests();
        NodeAssert.equal(
          requests.length,
          1,
          "The production worker must make one explicit model request.",
        );
        NodeAssert.ok(requests[0]?.messages[0].content.includes(scoringSeed.resultText));
        const durable = readFeatureScoringSmokeEvidence(
          NodePath.join(t3Home, "userdata/statev2.sqlite"),
        );
        const layout = await readComposerLayout(page, "federated-scoring-item");
        const primaryControlsRetained = await page
          .getByRole("button", {
            name: "Submit message",
            exact: true,
          })
          .isVisible();
        NodeAssert.equal(primaryControlsRetained, true);
        if (checksComposer)
          await page.getByRole("img", { name: "retained.png", exact: true }).waitFor();
        await page.screenshot({ path: NodePath.join(artifactsDir, "scoring-after.png") });
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-scoring.json"),
          JSON.stringify(
            {
              identity: scoringIdentity,
              assets: [manifestUrl, ...assets],
              seed: scoringSeed,
              model: scoringModelSelection,
              requests,
              durable,
              layout,
              existingDraftRetained: true,
              attachmentRetained: checksComposer,
              primaryControlsRetained,
            },
            null,
            2,
          ),
        );
        console.log(
          "Packaged scoring check passed: checkpoint work recovered through controlled HTTP generation and the emitted UI read the persisted score.",
        );
      }

      if (checksIndex && !checksComposition) {
        step = "running the packaged index helper and observing committed progress";
        NodeAssert.ok(indexResource);
        const manifestUrl = "t3code://app/federation/index-progress/mf-manifest.json";
        const manifest = (await (await requireResponse(manifestUrl)).json()) as {
          metaData: { remoteEntry: { path: string; name: string } };
          exposes: Array<{
            path: string;
            assets: { js: { sync: string[] }; css: { sync: string[] } };
          }>;
        };
        const contribution = manifest.exposes.find((entry) => entry.path === "./index");
        NodeAssert.ok(contribution?.assets.js.sync.length);
        NodeAssert.ok(contribution.assets.css.sync.length);
        const assets = [
          manifest.metaData.remoteEntry.path + manifest.metaData.remoteEntry.name,
          ...contribution.assets.js.sync,
          ...contribution.assets.css.sync,
        ].map((asset) => new URL(asset, manifestUrl).href);
        for (const asset of assets) {
          NodeAssert.ok(asset.startsWith("t3code://app/federation/index-progress/"));
          await requireResponse(asset);
        }
        const action = page.getByTestId("federated-index");
        const status = page.getByTestId("federated-index-status");
        const editor = page.getByTestId("composer-editor");
        await status.filter({ hasText: "Fixture index ready" }).waitFor();
        NodeAssert.equal(await action.isEnabled(), true);
        const before = await editor.textContent();
        NodeAssert.ok(before?.trim());
        await readComposerLayout(page, "federated-index-item");
        await action.scrollIntoViewIfNeeded();
        await page.screenshot({ path: NodePath.join(artifactsDir, "index-before.png") });
        await action.click();
        await status.filter({ hasText: "Indexed 3/3 files · 7 symbols" }).waitFor();
        await page.getByText("Index complete: 3 files, 7 symbols.", { exact: true }).waitFor();
        NodeAssert.equal(await editor.textContent(), before);
        if (checksComposer)
          await page.getByRole("img", { name: "retained.png", exact: true }).waitFor();
        const durable = readFeatureIndexSmokeEvidence(
          NodePath.join(t3Home, "userdata/statev2.sqlite"),
        );
        const layout = await readComposerLayout(page, "federated-index-item");
        const primaryControlsRetained = await page
          .getByRole("button", { name: "Submit message", exact: true })
          .isVisible();
        NodeAssert.equal(primaryControlsRetained, true);
        await page.screenshot({ path: NodePath.join(artifactsDir, "index-after.png") });
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-index.json"),
          JSON.stringify(
            {
              identity: indexIdentity,
              assets: [manifestUrl, ...assets],
              resource: indexResource,
              inheritedResourceRootIgnored: true,
              durable,
              layout,
              existingDraftRetained: true,
              attachmentRetained: checksComposer,
              primaryControlsRetained,
            },
            null,
            2,
          ),
        );
        console.log(
          "Packaged index check passed: the emitted UI observed committed progress from three durable tasks using the verified helper outside ASAR.",
        );
      }

      if (checksComposition) {
        NodeAssert.ok(indexResource);
        await runFeatureCompositionSmoke({
          page,
          t3Home,
          artifactsDir,
          resource: indexResource,
          onStep: (current) => {
            step = current;
          },
          readLayout: (itemTestId) => readComposerLayout(page, itemTestId),
        });
        console.log(
          "Packaged composition check passed: real provider start/steer/Stop, two context contributors, bounded policy approvals and the retained layout/index/helper ran together.",
        );
      }

      step = "opening the saved provider account through desktop hash history";
      await page.goto("t3code://app/#/settings/providers", { timeout: STEP_TIMEOUT_MS });
      const settings = page.getByRole("dialog", { name: "Settings", exact: true });
      await settings.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await settings.getByRole("button", { name: `Select ${accountName}`, exact: true }).click();
      const fieldNames = checksFixture ? ["Endpoint", "Model", "Account note"] : [];
      if (expectedAvailable) {
        const expectedValues = checksFixture
          ? [
              seededAccounts.federation_fixture_work.config.endpoint,
              "saved-model",
              "Keep this account across plugin restarts.",
            ]
          : [];
        for (const [index, name] of fieldNames.entries()) {
          const field = settings.getByRole("textbox", { name, exact: true });
          await field.waitFor({ state: "visible" });
          NodeAssert.equal(await field.inputValue(), expectedValues[index]);
          await field.scrollIntoViewIfNeeded();
        }
      } else {
        const reason = checksFixture
          ? "The client and device need the same provider plugin release."
          : "This provider's plugin is unavailable on this device.";
        await settings.getByText(reason).first().waitFor({ state: "visible" });
        await settings.getByText(reason).last().scrollIntoViewIfNeeded();
        for (const name of fieldNames) {
          NodeAssert.equal(await settings.getByRole("textbox", { name, exact: true }).count(), 0);
        }
        NodeAssert.equal(
          await settings
            .getByRole("switch", { name: `Enable ${accountName}`, exact: true })
            .isEnabled(),
          false,
        );
      }
      const savedSettings = JSON.parse(
        NodeFS.readFileSync(NodePath.join(t3Home, "userdata/settings.json"), "utf8"),
      ) as { providerInstances: typeof seededAccounts };
      NodeAssert.deepStrictEqual(
        savedSettings.providerInstances[accountId],
        seededAccounts[accountId],
      );
      NodeFS.mkdirSync(artifactsDir, { recursive: true });
      const evidenceName = `federated-${providerName}`;
      await page.screenshot({ path: NodePath.join(artifactsDir, `${evidenceName}-account.png`) });

      step = "checking provider discovery in the existing add-provider dialog";
      await settings.getByRole("button", { name: "Add provider", exact: true }).first().click();
      const dialog = page.getByRole("dialog", { name: "Add provider", exact: true });
      await dialog.waitFor({ state: "visible" });
      const option = dialog.getByRole("radio", { name: providerLabel, exact: true });
      const showMore = dialog.getByRole("button", { name: "Show more", exact: true });
      if (!(await option.isVisible()) && (await showMore.isVisible())) await showMore.click();
      if (expectedAvailable) {
        await option.click();
        await dialog.getByRole("button", { name: "Next", exact: true }).click();
        await dialog.getByRole("button", { name: "Next", exact: true }).click();
        await (
          checksFixture
            ? dialog.getByRole("textbox", { name: fieldNames[0]!, exact: true })
            : dialog.getByText(
                "This driver has no required configuration. You can add the instance now.",
              )
        ).waitFor({ state: "visible" });
        await page.screenshot({ path: NodePath.join(artifactsDir, `${evidenceName}-add.png`) });
      } else {
        NodeAssert.equal(
          await option.count(),
          0,
          "Unavailable plugins must not offer new accounts.",
        );
      }
      if (
        failedRequests.length > 0 ||
        rendererErrors.some(
          (error) => error.includes("Provider plugin '") && error.includes("is unavailable"),
        )
      ) {
        throw new Error(`The browser artifact failed to load. ${failedRequests.join("\n")}`);
      }

      step = "verifying the packaged server selected the expected plugin releases";
      const serverSpans = NodeFS.readFileSync(
        NodePath.join(t3Home, "userdata/logs/server.trace.ndjson"),
        "utf8",
      )
        .split("\n")
        // The server can be appending its next record while this read takes place.
        .slice(0, -1)
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly type: string;
              readonly name: string;
              readonly exit: { readonly _tag: string; readonly cause?: string };
            },
        )
        .filter((record) => record.type === "effect-span");
      if (checksFeature) {
        const featureCalls = serverSpans.filter((span) => span.name === "FeatureRuntime.invoke");
        const featureReads = serverSpans.filter(
          (span) => span.name === "ThreadContextFeature.read",
        );
        const expectedAvailable =
          !values["feature-server-unavailable"] && !values["feature-release-mismatch"];
        if (expectedAvailable) {
          NodeAssert.ok(featureCalls.some((span) => span.exit._tag === "Success"));
          NodeAssert.ok(featureReads.some((span) => span.exit._tag === "Success"));
        } else {
          NodeAssert.equal(
            featureCalls.length,
            0,
            "Unavailable features must not send an invocation.",
          );
          NodeAssert.equal(
            featureReads.length,
            0,
            "Unavailable features must not enter the handler.",
          );
        }
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-server-trace.json"),
          JSON.stringify({ expectedAvailable, calls: featureCalls, reads: featureReads }, null, 2),
        );
      }
      if (checksTransaction) {
        const commands = serverSpans.filter((span) => span.name === "DomainCommit.execute");
        const executions = serverSpans.filter((span) => span.name === "TransactionFixture.settle");
        const completions = serverSpans.filter((span) => span.name === "DomainCommit.completeTask");
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-transaction-trace.json"),
          JSON.stringify({ commands, executions, completions }, null, 2),
        );
        NodeAssert.equal(commands.length, checksIndex ? 2 : 1);
        NodeAssert.ok(commands.every((span) => span.exit._tag === "Success"));
        NodeAssert.equal(executions.length, 1, "The transaction task must execute once.");
        NodeAssert.equal(executions[0]?.exit._tag, "Success");
        NodeAssert.equal(completions.length, 1 + (checksScoring ? 1 : 0) + (checksIndex ? 3 : 0));
        NodeAssert.ok(completions.every((span) => span.exit._tag === "Success"));
      }
      if (checksScoring) {
        const generations = serverSpans.filter((span) => span.name === "GenerationPort.generate");
        const executions = serverSpans.filter((span) => span.name === "ScoringFixture.scoreResult");
        const reads = serverSpans.filter((span) => span.name === "ScoringFixture.readResult");
        for (const spans of [generations, executions, reads]) {
          NodeAssert.equal(spans.length, 1);
          NodeAssert.equal(spans[0]?.exit._tag, "Success");
        }
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-scoring-trace.json"),
          JSON.stringify({ generations, executions, reads }, null, 2),
        );
      }
      if (checksIndex) {
        const subscriptions = serverSpans.filter(
          (span) => span.name === "FeatureRuntime.subscribe",
        );
        const executions = serverSpans.filter((span) => span.name === "IndexProgress.indexChunk");
        const helpers = serverSpans.filter((span) => span.name === "FeatureResources.run");
        NodeAssert.ok(subscriptions.some((span) => span.exit._tag === "Success"));
        for (const spans of [executions, helpers]) {
          NodeAssert.equal(spans.length, 3);
          NodeAssert.ok(spans.every((span) => span.exit._tag === "Success"));
        }
        NodeFS.writeFileSync(
          NodePath.join(artifactsDir, "feature-index-trace.json"),
          JSON.stringify({ subscriptions, executions, helpers }, null, 2),
        );
      }
      const releaseLoads = serverSpans.filter(
        (span) => span.name === "ProviderPlugins.loadRelease",
      );
      const targetCreation = checksFixture ? "FixtureDriver.create" : "CursorDriver.create";
      const otherCreation = checksFixture ? "CursorDriver.create" : "FixtureDriver.create";
      const creations = serverSpans.filter((span) => span.name === targetCreation);
      const otherCreations = serverSpans.filter((span) => span.name === otherCreation);
      const remoteDefects = serverSpans.filter(
        ({ exit }) =>
          exit._tag === "Failure" &&
          /\b(?:TypeError|ReferenceError):/.test(exit.cause ?? "") &&
          /remoteEntry\.js|__federation_expose_/.test(exit.cause ?? ""),
      );
      const successfulLoads = releaseLoads.filter((span) => span.exit._tag === "Success").length;
      const failedLoads = releaseLoads.filter((span) => span.exit._tag === "Failure").length;
      const expectedOutcome =
        releaseLoads.length === 2 &&
        successfulLoads === (expectedServerAvailable ? 2 : 1) &&
        failedLoads === (expectedServerAvailable ? 0 : 1) &&
        (expectedServerAvailable
          ? creations.length > 0 && creations.every((span) => span.exit._tag === "Success")
          : creations.length === 0) &&
        otherCreations.length > 0 &&
        otherCreations.every((span) => span.exit._tag === "Success");
      const serverTrace = [...releaseLoads, ...creations, ...otherCreations, ...remoteDefects].map(
        ({ name, exit }) => ({ name, exit }),
      );
      NodeFS.writeFileSync(
        NodePath.join(artifactsDir, `${evidenceName}.json`),
        JSON.stringify(
          {
            manifest: manifestUrl,
            assets,
            scriptPolicy,
            settingsFields: fieldNames,
            accountId,
            retainedAccount: savedSettings.providerInstances[accountId],
            serverAvailable: expectedServerAvailable,
            clientCompatible: expectedAvailable,
            server: expectedAvailable
              ? "available"
              : checksFixture
                ? "release-mismatch"
                : "unavailable",
            expectedOutcome,
            serverTrace,
          },
          null,
          2,
        ),
      );
      if (remoteDefects.length > 0 || !expectedOutcome) {
        throw new Error(
          `The packaged server did not report the expected plugin outcome; see ${evidenceName}.json.`,
        );
      }
      console.log(
        `Packaged ${providerName} check passed: real browser artifacts and saved account verified; ${expectedAvailable ? "matching release usable in Settings" : "unavailable release safely retained"}.`,
      );
    }
  } catch (error) {
    console.error(`Renderer URL: ${page.url()}`);
    try {
      NodeFS.mkdirSync(artifactsDir, { recursive: true });
      await page.screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 });
    } catch (artifactError) {
      console.error("Could not save the smoke check screenshot.", artifactError);
    }
    throw error;
  }
  if (checksPolicyLifecycle) {
    const lifecycleArtifacts = NodePath.join(artifactsDir, "policy-lifecycle");
    NodeFS.mkdirSync(lifecycleArtifacts, { recursive: true });
    const launches: Array<{
      phase: "available" | "missing" | "restored";
      desktopPid: number;
      serverPid: number;
      serverStartedAt: string;
    }> = [];
    let lifecycleState: Awaited<ReturnType<typeof runFeaturePolicyLifecycleSmoke>> | undefined;
    for (const phase of ["available", "missing", "restored"] as const) {
      if (phase !== "available") {
        step = `relaunching with routing code ${phase}`;
        await closePackagedApp();
        page = await launchPackagedApp(phase !== "missing");
        await page.locator("li[data-thread-item]", { hasText: THREAD_TITLE }).waitFor();
      }
      const previousLaunch = launches.at(-1);
      const runtime = await waitForLifecycleRuntime(
        previousLaunch === undefined
          ? undefined
          : { pid: previousLaunch.serverPid, startedAt: previousLaunch.serverStartedAt },
      );
      const desktopPid = child?.pid;
      NodeAssert.ok(desktopPid, `${phase}: The desktop launch has a process ID.`);
      NodeAssert.ok(
        launches.every((launch) => launch.desktopPid !== desktopPid),
        `${phase}: The desktop process is fresh.`,
      );
      NodeAssert.ok(
        launches.every((launch) => launch.serverPid !== runtime.pid),
        `${phase}: The backend process is fresh.`,
      );
      NodeAssert.ok(
        launches.every((launch) => launch.serverStartedAt !== runtime.startedAt),
        `${phase}: The backend has a fresh startup time.`,
      );
      launches.push({
        phase,
        desktopPid,
        serverPid: runtime.pid,
        serverStartedAt: runtime.startedAt,
      });
      NodeFS.writeFileSync(
        NodePath.join(lifecycleArtifacts, "launches.json"),
        JSON.stringify({ launches }, null, 2),
      );
      const phaseArtifacts = NodePath.join(lifecycleArtifacts, phase);
      NodeFS.mkdirSync(phaseArtifacts, { recursive: true });
      const phaseOptions = {
        page,
        t3Home,
        artifactsDir: phaseArtifacts,
        onStep: (current: string) => {
          step = current;
        },
      };
      try {
        if (phase === "available") {
          lifecycleState = await runFeaturePolicyLifecycleSmoke({ ...phaseOptions, phase });
        } else {
          NodeAssert.ok(lifecycleState, `${phase}: The earlier launch captured lifecycle state.`);
          lifecycleState = await runFeaturePolicyLifecycleSmoke({
            ...phaseOptions,
            phase,
            state: lifecycleState,
          });
        }
      } catch (error) {
        await page
          .screenshot({ path: NodePath.join(phaseArtifacts, "failure.png"), timeout: 10_000 })
          .catch(() => {});
        throw error;
      }
    }
    console.log(
      "Packaged policy lifecycle passed: one isolated home retained exact work and approvals across available, missing, and restored routing code.",
    );
  }
  console.log("Desktop launch check passed: the app opened and showed the seeded thread.");
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  try {
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    if (rendererErrors.length > 0) {
      NodeFS.writeFileSync(
        NodePath.join(artifactsDir, "renderer-errors.log"),
        rendererErrors.join("\n"),
      );
      console.error(rendererErrors.join("\n"));
    }
    const logs = NodePath.join(t3Home, "userdata/logs");
    if (NodeFS.existsSync(logs)) {
      NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
      const serverLog = NodePath.join(logs, "server-child.log");
      if (NodeFS.existsSync(serverLog)) {
        console.error("\nLast backend output (server-child.log):");
        console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
      }
    }
  } catch (artifactError) {
    console.error("Could not save smoke check artifacts.", artifactError);
  }
  process.exitCode = 1;
} finally {
  await closePackagedApp();
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  await fixtureArtifacts?.close();
  await featureArtifacts?.close();
  await transactionArtifacts?.close();
  await scoringArtifacts?.close();
  await scoringModel?.close();
  await indexArtifacts?.close();
  await compositionArtifacts?.close();
}

import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  answerFeatureInvoke,
  featureBridgeContext,
  type FeatureInvokeParams,
} from "@t3tools/client-runtime/pluginRuntime/featureBridge";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import type {
  NavigationPageMount,
  PluginRuntimeInbound,
  PluginRuntimeMount,
  PluginRuntimeOutbound,
  SearchMount,
  SearchResults,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { pluginReadOwner } from "@t3tools/client-runtime/pluginRuntime/search";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { FeatureResult } from "@t3tools/plugin-api/feature-client";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { uiPlugin } from "@t3tools/plugin-thread-context/project-search-client";
import {
  projectIndexRead,
  projectWorkerIdentity,
  projectWorkerRelease,
} from "@t3tools/plugin-thread-context/project-search-metadata";
import { describe, expect, it } from "@rstest/core";

import { createBridgedFeatureClient } from "./bridgedFeatureClient";
import { startRuntimeSearch } from "./runtimeSearch";

/** The shipping project-search fixture: its release's declarations and its real web remote. */
const shipped = projectWorkerRelease({ platform: "linux", architecture: "x64" });
const release = {
  format: 1,
  ...projectWorkerIdentity,
  ...uiHostCompatibility,
  contributions: shipped.contributions,
  artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./project-worker-search" } },
} as const;
const pageId = `${release.pluginId}/details`;
const scope = { environmentId: "env-a", projectId: "project-a" };
/** The project scope as it crosses the bridge. */
const wireScope = {
  type: "project" as const,
  environmentId: EnvironmentId.make(scope.environmentId),
  projectId: ProjectId.make(scope.projectId),
};
const admitted = [{ pluginId: release.pluginId, releaseId: release.releaseId }];
const config = {
  environment: { environmentId: EnvironmentId.make("env-a") } as ServerConfig["environment"],
  featurePlugins: [
    {
      ...projectWorkerIdentity,
      hostApiVersion: featureHostCompatibility.hostApiVersion,
      generation: "generation-a",
      available: true,
      operations: shipped.operations ?? [],
    },
  ],
};
const feature = featureBridgeContext({
  owner: pluginReadOwner(scope),
  config,
  admitted,
  canRead: true,
  canReadFiles: false,
})!;

function registry() {
  const composed = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  composed.register(release, { uiPlugin });
  return composed;
}

const record = (keys: readonly string[]) => ({
  revision: 1,
  record: {
    key: "index",
    schemaVersion: 1,
    value: { file: "src/index.ts", sha256: "a".repeat(64), keys },
  },
});

type Invoke = (
  params: FeatureInvokeParams,
  generation: string,
  signal: AbortSignal,
) => Promise<FeatureResult<unknown, unknown>>;

/** The native host and the runtime page, joined in memory as the WebView joins them. */
function connect(mount: PluginRuntimeMount, invoke: Invoke) {
  const results: Array<{ readonly results: SearchResults; readonly query: string }> = [];
  let client!: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    // The host's real answer: the page's claim checked against the host's own context.
    handlers: () => ({
      "feature.invoke": (params, signal) => answerFeatureInvoke(feature, params, signal, invoke),
    }),
    send: (message: PluginRuntimeInbound) =>
      queueMicrotask(() => client.receive(JSON.stringify(message))),
    onState: () => {},
    onSearchResults: (page, query) => results.push({ results: page, query }),
  });
  client = createPluginRuntimeClient((message: PluginRuntimeOutbound) =>
    queueMicrotask(() => host.receive(JSON.stringify(message))),
  );
  return { host, client, results };
}

/** Everything here moves on microtasks, as the bridge does; no clock is involved. */
const settle = async () => {
  for (let index = 0; index < 200; index++) await Promise.resolve();
};

const searchMount: SearchMount = { surface: "search.source", scope, admitted, feature };

describe("plugin runtime search", () => {
  it("runs the shipping project search through the host and opens its own page", async () => {
    const reads: Array<[FeatureInvokeParams, string]> = [];
    const { host, client, results } = connect(searchMount, async (params, generation) => {
      reads.push([params, generation]);
      return { ok: true, value: record(["alpha", "alphabet", "beta"]) };
    });
    const stop = startRuntimeSearch(client, searchMount, registry());
    host.query("alpha");
    await settle();
    expect(reads).toEqual([
      [
        {
          identity: {
            ...projectWorkerIdentity,
            hostApiVersion: featureHostCompatibility.hostApiVersion,
          },
          operation: {
            localId: projectIndexRead.localId,
            version: projectIndexRead.version,
            scope: "project",
            access: "read",
          },
          input: {},
          scope: { type: "project", ...scope },
        },
        "generation-a",
      ],
    ]);
    expect(results.map(({ query }) => query)).toEqual(["alpha", "alpha"]);
    expect(results[0]!.results).toEqual({
      seq: 0,
      sourceId: `${release.pluginId}/index`,
      results: [
        { id: "alpha", title: "alpha", pageId, resultKey: "alpha" },
        { id: "alphabet", title: "alphabet", pageId, resultKey: "alphabet" },
      ],
      done: false,
    });
    expect(results[1]!.results).toMatchObject({ results: [], done: true });
    stop();
  });

  it("cancels a superseded query's read and drops its late results", async () => {
    const signals: AbortSignal[] = [];
    const answers: Array<(value: FeatureResult<unknown, unknown>) => void> = [];
    const { host, client, results } = connect(searchMount, (_params, _generation, signal) => {
      signals.push(signal);
      return new Promise((resolve) => answers.push(resolve));
    });
    const stop = startRuntimeSearch(client, searchMount, registry());
    host.query("alp");
    await settle();
    expect(signals).toHaveLength(1);
    host.query("bet");
    await settle();
    // The page cancelled the first read at the host as soon as the new query arrived.
    expect(signals[0]!.aborted).toBe(true);
    expect(signals).toHaveLength(2);
    answers[0]!({ ok: true, value: record(["alpha"]) });
    answers[1]!({ ok: true, value: record(["beta"]) });
    await settle();
    expect(results.flatMap(({ results: page }) => page.results.map(({ id }) => id))).toEqual([
      "beta",
    ]);
    expect(results.every(({ query, results: page }) => query === "bet" && page.seq === 1)).toBe(
      true,
    );
    stop();
  });

  it("refuses reads of releases the search was not admitted to", async () => {
    const reads: unknown[] = [];
    const { client } = connect(searchMount, async (params) => {
      reads.push(params);
      return { ok: true, value: null };
    });
    const request = (pluginId: string, releaseId: string) =>
      client.request("feature.invoke", {
        identity: { pluginId, releaseId, hostApiVersion: "1" },
        operation: { localId: "project-index", version: "1", scope: "project", access: "read" },
        input: {},
        scope: wireScope,
      });
    expect(await request("other/plugin", release.releaseId)).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(await request(release.pluginId, "older")).toEqual({ ok: false, code: "forbidden" });
    expect(reads).toEqual([]);
  });

  it("gives a page opened from a result only its own plugin's reads, in its own scope", async () => {
    const mount: NavigationPageMount = {
      surface: "navigation.page",
      contributionId: pageId,
      scope,
      resultKey: "alpha",
      feature,
    };
    const reads: unknown[] = [];
    const { client } = connect(mount, async (params) => {
      reads.push(params);
      return { ok: true, value: record(["alpha"]) };
    });
    const features = createBridgedFeatureClient(client, mount.feature!);
    const own = {
      ...projectWorkerIdentity,
      hostApiVersion: featureHostCompatibility.hostApiVersion,
    };
    const projectScope = { type: "project" as const, ...scope };
    expect(await features.invoke(own, projectIndexRead, {}, { scope: projectScope })).toMatchObject(
      { ok: true, value: { revision: 1 } },
    );
    // Another plugin's read is refused by the bridge; another project by the host's context.
    expect(
      await features.invoke(
        { ...own, pluginId: "other/plugin" },
        projectIndexRead,
        {},
        { scope: projectScope },
      ),
    ).toMatchObject({ ok: false, code: "forbidden" });
    expect(
      await features.invoke(
        own,
        projectIndexRead,
        {},
        { scope: { ...projectScope, projectId: "project-b" } },
      ),
    ).toMatchObject({ ok: false, code: "invalid-scope" });
    expect(reads).toHaveLength(1);
    // A page mounted without a context reads nothing.
    const { feature: _feature, ...withoutFeature } = mount;
    const closed = connect(withoutFeature, async () => ({ ok: true, value: null }));
    expect(
      await closed.client.request("feature.invoke", {
        identity: own,
        operation: { localId: "project-index", version: "1", scope: "project", access: "read" },
        input: {},
        scope: wireScope,
      }),
    ).toEqual({ ok: false, code: "forbidden" });
  });
});

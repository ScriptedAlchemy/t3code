import {
  EnvironmentId,
  PluginOperationError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerFeaturePlugin,
  type ServerProvider,
} from "@t3tools/contracts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as PstackFeatureHost from "./PstackFeatureHost.ts";
import * as PstackPack from "./PstackPack.ts";
import { PSTACK_PLUGIN_ID, PSTACK_PROVIDER_OPERATION, pstackHash } from "./providerContract.ts";

export const claudeProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-25T00:00:00Z",
  slashCommands: [],
  skills: [],
  models: BUNDLED_CLAUDE_MODEL_CATALOG.models.map(({ model }) => model),
};

const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const disabledLayer = Layer.mock(PstackPack.PstackPack)({
  catalog: Effect.undefined,
  catalogUpdates: Stream.empty,
  expandComposer: (input) => Effect.succeed(input),
});

/** What a pack reads besides its files: config, settings and the advertised providers. */
export const dependencies = (
  root: string,
  providers: ReadonlyArray<ServerProvider>,
  settingsLayer: ReturnType<typeof ServerSettings.layerTest>,
) =>
  Layer.mergeAll(
    ServerConfig.layerTest(root, root),
    settingsLayer,
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
    }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
    }),
  );

const pluginEntry = (releaseId: string): ServerFeaturePlugin => ({
  pluginId: PSTACK_PLUGIN_ID,
  releaseId,
  hostApiVersion: "1",
  available: true,
  generation: "gen-test",
  operations: [{ ...PSTACK_PROVIDER_OPERATION, scope: "project", access: "read" }],
});

/** An installed pstack plugin. Tests edit `files` and `entry` as an update or a user would. */
const makePlugin = (files: Map<string, string>) => {
  const entries = () =>
    [...files].map(([packPath, text]) => ({
      packPath,
      executable: packPath.endsWith(".sh"),
      bytes: new TextEncoder().encode(text),
    }));
  const plugin = {
    files,
    entry: pluginEntry("pstack-1") as ServerFeaturePlugin | undefined,
    failing: false,
    release: (releaseId: string) => {
      plugin.entry = pluginEntry(releaseId);
    },
    hash: () => pstackHash(entries()),
  };
  const binding: PstackFeatureHost.PstackFeatureBinding = {
    environmentId: EnvironmentId.make("environment:pstack-test"),
    anyProject: Effect.succeed(ProjectId.make("pack-test")),
    firstProject: Stream.empty,
    runtime: {
      get catalog() {
        return plugin.entry === undefined ? [] : [plugin.entry];
      },
      catalogChanges: Stream.empty,
      invoke: ({ input, requestId, releaseId, generation }) =>
        Effect.suspend(() => {
          if (plugin.failing)
            return Effect.fail(
              new PluginOperationError({ requestId, code: "internal", retryable: false }),
            );
          const { offset } = input as { readonly offset: number | null };
          const pack = entries();
          return Effect.succeed({
            requestId,
            releaseId,
            generation,
            value:
              offset === null
                ? {
                    version: "test",
                    hash: pstackHash(pack),
                    files: pack.map((entry) => ({
                      path: entry.packPath,
                      executable: entry.executable,
                      size: entry.bytes.length,
                    })),
                  }
                : {
                    data: Buffer.concat(pack.map((entry) => entry.bytes))
                      .subarray(offset)
                      .toString("base64"),
                  },
          });
        }),
    },
  };
  return { plugin, binding };
};

export const makeFixture = Effect.fn("PstackPackTest.makeFixture")(function* (
  providers: ReadonlyArray<ServerProvider> = [],
  settingsLayer: ReturnType<typeof ServerSettings.layerTest> = ServerSettings.layerTest({
    pstackEnabled: true,
  }),
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pstack-" });
  const { plugin, binding } = makePlugin(
    new Map([
      [
        "roles.json",
        yield* encodeManifest({
          schemaVersion: 1,
          roles: [
            {
              label: "architect runners",
              kind: "panel",
              defaults: [
                { kind: "model", model: "claude-opus-5-5", effort: "xhigh" },
                { kind: "model", model: "gpt-6-astra", effort: "high" },
              ],
            },
          ],
        }),
      ],
      ["scripts/helper.sh", "#!/bin/sh\nexit 0\n"],
      [
        "skills/architect/SKILL.md",
        "---\nname: architect\ndescription: Design: a system.\ndisable-model-invocation: true\n---\nArchitect",
      ],
      [
        "skills/setup-pstack/SKILL.md",
        "---\nname: setup-pstack\ndescription: Configure roles.\n---\nRead roles.json for defaults.\n",
      ],
    ]),
  );
  const layer = PstackPack.layer.pipe(
    Layer.provide(
      Layer.succeed(PstackFeatureHost.PstackFeatureHost, {
        current: () => binding,
        bind: () => Effect.void,
      }),
    ),
    Layer.provide(dependencies(root, providers, settingsLayer)),
  );
  return { layer, settingsLayer, plugin, stateDir: path.join(root, "userdata") };
});

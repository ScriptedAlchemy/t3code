import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PluginOperationError,
  type PluginOperationInput,
  type ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SkillPackHost from "./SkillPackHost.ts";
import * as SkillPacks from "./SkillPacks.ts";
import { skillPackHash } from "@t3tools/plugin-api/feature-skill-pack";

const packOperation = {
  localId: "pstack-pack",
  version: "1",
  scope: "project",
  access: "read",
} as const;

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

export const disabledLayer = Layer.mock(SkillPacks.SkillPacks)({
  catalog: Effect.undefined,
  catalogUpdates: Stream.empty,
  references: () => false,
  expandComposer: (input) => Effect.succeed(input),
});

/** What a pack reads besides its files: config, settings and the advertised providers. */
export const dependencies = (
  root: string,
  providers: ReadonlyArray<ServerProvider>,
  settingsLayer: ReturnType<typeof ServerSettings.layerTest>,
  beforeProviders = Effect.void,
) =>
  Layer.mergeAll(
    ServerConfig.layerTest(root, root),
    settingsLayer,
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.as(beforeProviders, providers),
    }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
    }),
  );

const pluginEntry = (releaseId: string): ServerFeaturePlugin => ({
  pluginId: "t3/pstack",
  releaseId,
  hostApiVersion: "1",
  available: true,
  generation: "gen-test",
  operations: [packOperation],
  skillPack: {
    prefix: "pstack",
    operationId: packOperation.localId,
    replacesNative: ["codex", "claude"],
  },
  modelRoles: [
    {
      localId: "architect-runners",
      title: "architect runners",
      kind: "panel",
      defaults: [
        { kind: "model", model: "claude-opus-5-5", effort: "xhigh" },
        { kind: "model", model: "gpt-6-astra", effort: "high" },
      ],
    },
  ],
});

/** An installed pstack plugin. Tests edit `files` and `entry` as an update or a user would. */
const makePlugin = Effect.fn("SkillPacksTest.makePlugin")(function* (files: Map<string, string>) {
  const entries = () =>
    [...files].map(([packPath, text]) => ({
      packPath,
      executable: packPath.endsWith(".sh"),
      bytes: new TextEncoder().encode(text),
    }));
  const additional = yield* SubscriptionRef.make<ReadonlyArray<ServerFeaturePlugin>>([]);
  const plugin = {
    files,
    additional,
    calls: [] as PluginOperationInput[],
    entry: pluginEntry("pstack-0.16.0-t3code.5") as ServerFeaturePlugin | undefined,
    disable: () => {
      if (plugin.entry) plugin.entry = { ...plugin.entry, available: false };
    },
    failing: false,
    release: (releaseId: string) => {
      plugin.entry = pluginEntry(releaseId);
    },
    hash: () => skillPackHash(entries()),
  };
  const binding: SkillPackHost.SkillPackBinding = {
    environmentId: EnvironmentId.make("environment:pstack-test"),
    anyProject: Effect.succeed(ProjectId.make("pack-test")),
    firstProject: Stream.empty,
    runtime: {
      get catalog() {
        const other = SubscriptionRef.getUnsafe(additional);
        return plugin.entry === undefined ? other : [plugin.entry, ...other];
      },
      catalogChanges: SubscriptionRef.changes(additional).pipe(
        Stream.map(() => binding.runtime.catalog),
      ),
      invoke: (operation) =>
        Effect.suspend(() => {
          plugin.calls.push(operation);
          const { input, requestId, releaseId, generation } = operation;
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
                    hash: skillPackHash(pack),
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
});

export const makeFixture = Effect.fn("SkillPacksTest.makeFixture")(function* (
  providers: ReadonlyArray<ServerProvider> = [],
  settingsLayer: ReturnType<typeof ServerSettings.layerTest> = ServerSettings.layerTest(),
  beforeProviders = Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pstack-" });
  const { plugin, binding } = yield* makePlugin(
    new Map([
      ["scripts/helper.sh", "#!/bin/sh\nexit 0\n"],
      [
        "skills/architect/SKILL.md",
        "---\nname: architect\ndescription: Design: a system.\ndisable-model-invocation: true\n---\nArchitect",
      ],
      [
        "skills/setup-pstack/SKILL.md",
        "---\nname: setup-pstack\ndescription: Configure roles.\n---\nConfigure model roles.\n",
      ],
    ]),
  );
  const layer = SkillPacks.layer.pipe(
    Layer.provide(
      Layer.succeed(SkillPackHost.SkillPackHost, {
        bound: Effect.succeed(binding),
        current: () => binding,
        bind: () => Effect.void,
      }),
    ),
    Layer.provide(dependencies(root, providers, settingsLayer, beforeProviders)),
  );
  return { layer, settingsLayer, plugin, stateDir: path.join(root, "userdata") };
});

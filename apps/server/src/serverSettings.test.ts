import * as NodeUtil from "node:util";
import * as Fiber from "effect/Fiber";
import {
  BUILT_IN_PROVIDER_PLUGIN_ID,
  type ProviderPluginRelease,
  type ProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import { ProviderDriverCatalog } from "./provider/ProviderDriverCatalog.ts";
import { loadProviderPlugins } from "./plugins/providerPlugins.ts";
import { reserveProviderOwnership } from "./plugins/providerOwnership.ts";
import { restoreProviderSecretFields } from "./settingsSecrets.ts";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SimlockDeviceHostConfig } from "@t3tools/contracts/device";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProjectScript } from "@t3tools/contracts/project";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  readProviderPreparationSelection,
  withProviderPreparationSelection,
} from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  ServerSettingsError,
  ServerSettings,
  ServerSettingsPatch,
  type SettingsFileFault,
  UsageLimitSourceConfig,
  makeProviderSettingsSchema,
  secretSetting,
} from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import { createModelSelection } from "@t3tools/shared/model";
import { assert, describe, it } from "effect-rstest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SchemaAST from "effect/SchemaAST";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { sourceControlHostSecretName } from "./sourceControl/sourceControlHostSecrets.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as SecretProviderCatalog from "./secrets/SecretProviderCatalog.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import * as ServerSettingsModule from "./serverSettings.ts";
import { SECRET_REDACTED } from "./settingsSecrets.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeSettingsErrorJson = Schema.encodeSync(Schema.toCodecJson(ServerSettingsError));
// Clients from before HTTP sources decode only "cliproxy" and reject the whole settings payload.
const decodePreHttpUsageLimitSources = Schema.decodeUnknownSync(
  Schema.Record(
    UsageLimitSourceId,
    Schema.Struct({ ...UsageLimitSourceConfig.fields, kind: Schema.Literal("cliproxy") }),
  ),
);

const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));
const decodeServerSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const encodeServerSettingsError = Schema.encodeSync(ServerSettingsError);

const layerServerSettings = (policy?: ManagedPolicyDocument) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

const layerServerSettingsWithSecrets = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

/** Paths of fields typed `SettingsSecretValue` that clients decode with the settings schema itself. */
function strictSecretReferencePaths(
  ast: SchemaAST.AST,
  path = "",
  seen = new Set<SchemaAST.AST>(),
): ReadonlyArray<string> {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const walk = (type: SchemaAST.AST, at: string): ReadonlyArray<string> =>
    type.context?.annotations?.settingsSecretReference === true
      ? [at]
      : strictSecretReferencePaths(type, `${at}.`, seen);
  if (SchemaAST.isObjects(ast)) {
    return [
      ...ast.propertySignatures.flatMap((property) =>
        walk(property.type, `${path}${String(property.name)}`),
      ),
      ...ast.indexSignatures.flatMap((signature) => walk(signature.type, `${path}*`)),
    ];
  }
  if (SchemaAST.isArrays(ast)) {
    return [...ast.elements, ...ast.rest].flatMap((element) => walk(element, `${path}[]`));
  }
  if (SchemaAST.isUnion(ast)) {
    return ast.types.flatMap((member) => strictSecretReferencePaths(member, path, seen));
  }
  if (SchemaAST.isSuspend(ast)) return strictSecretReferencePaths(ast.thunk(), path, seen);
  return [];
}

const ContributedSettings = makeProviderSettingsSchema({
  apiKey: SettingsSecretValue.pipe(
    secretSetting,
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({ title: "API key" }),
  ),
});

function contributedProviderFixture(kind: "cursor" | "contributedProvider") {
  const driverKind = ProviderDriverKind.make(kind);
  const pluginId = kind === "cursor" ? BUILT_IN_PROVIDER_PLUGIN_ID : "example/contributed";
  const release: ProviderPluginRelease = {
    format: 1,
    pluginId,
    releaseId: "contributed-v1",
    ...providerHostCompatibility,
    providers: [{ localId: kind, driverKind, driverOrder: 3 }],
    artifacts: {
      node: {
        entry: "https://plugins.example.test/contributed/v1/mf-manifest.json",
        expose: "./provider",
      },
      web: { entry: "/federation/contributed/v1/mf-manifest.json", expose: "./provider" },
    },
  };
  const selection: ProviderPluginSelection = { format: 1, plugins: [{ enabled: true, release }] };
  const remote = {
    providerPlugin: {
      pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      providers: [
        {
          localId: kind,
          driverKind,
          driver: {
            driverKind,
            metadata: { displayName: "Contributed" },
            configSchema: ContributedSettings,
            defaultConfig: () => ({ apiKey: "" }),
            create: () => Effect.die("A settings test never launches this driver."),
          },
        },
      ],
    },
  };
  return { driverKind, selection, remote };
}

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("server settings", (it) => {
  it.effect("moves saved choices off retired pool and route instances, once", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const route = ProviderInstanceId.make("inference_codex_0000000000000000");
      const pool = ProviderInstanceId.make("pool_claudeAgent");
      const codex = ProviderInstanceId.make("codex");
      const named = ProviderInstanceId.make("inference_codex_host");
      const driver = ProviderDriverKind.make("codex");
      const native = { driver, config: { setupMode: "managed", homePath: "/native/home" } };
      const preference = { hiddenModels: [], modelOrder: ["gpt-fixture"] };
      const retiredInferenceVariable = "T3_INFERENCE_KEY";
      const secretName = `provider-env-${Buffer.from(route).toString("base64url")}-${Buffer.from(retiredInferenceVariable).toString("base64url")}`;
      yield* secrets.set(secretName, new TextEncoder().encode("saved-route-key"));
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          retiredPoolRoutes: { codex: route },
          providerPools: { claudeAgent: { memberInstanceIds: ["claudeAgent"] } },
          providerInstances: {
            [route]: {
              driver,
              config: { setupMode: "inference" },
              environment: [
                { name: retiredInferenceVariable, value: "", sensitive: true, valueRedacted: true },
              ],
            },
            [pool]: { driver: "claudeAgent", config: { setupMode: "inference" } },
            [codex]: native,
            // A name the user chose is not a retired shape.
            [named]: { driver },
          },
          favorites: [{ provider: route, model: "gpt-fixture" }],
          providerModelPreferences: { [route]: preference },
          textGenerationModelSelection: { instanceId: route, model: "gpt-fixture" },
          defaultModelSelection: { instanceId: pool, model: "claude-fixture" },
          projectSettingsOverrides: {
            project: { defaultModelSelection: { instanceId: route, model: "gpt-fixture" } },
          },
        }),
      );

      const upgraded = yield* service.getSettings;
      assert.deepEqual(Object.keys(upgraded.providerInstances), [codex, named]);
      assert.deepEqual(upgraded.providerInstances[codex], native);
      assert.deepEqual(upgraded.favorites, [{ provider: codex, model: "gpt-fixture" }]);
      assert.deepEqual(upgraded.providerModelPreferences, { [codex]: preference });
      assert.equal(upgraded.textGenerationModelSelection.instanceId, codex);
      assert.equal(upgraded.defaultModelSelection?.instanceId, "claudeAgent");
      assert.equal(
        upgraded.projectSettingsOverrides[ProjectId.make("project")]?.defaultModelSelection
          ?.instanceId,
        codex,
      );
      assert.isTrue(Option.isNone(yield* secrets.get(secretName)));
      const written = yield* fs.readFileString(config.settingsPath);
      for (const gone of [route, pool, "retiredPoolRoutes", "providerPools"]) {
        assert.notInclude(written, gone);
      }

      // A load that rewrote the file would drop this formatting.
      const reformatted = JSON.stringify(JSON.parse(written), null, 4);
      yield* fs.writeFileString(config.settingsPath, reformatted);
      const reloaded = yield* Effect.gen(function* () {
        return yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(ManagedPolicy.layerTest())),
        ),
      );
      assert.deepEqual(reloaded, upgraded);
      assert.equal(yield* fs.readFileString(config.settingsPath), reformatted);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("restores native provider settings and removes only the retired grant secrets", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const proxyHome = "/state/providers/inference/codex";
      const retiredInferenceMode = "inference";
      const retiredInferenceKey = "inferenceKey";
      const retiredInferenceRoute = {
        inferenceEnabled: true, // retiredInference
        inferenceHostId: "host", // retiredInference
        inferenceHomePath: proxyHome, // retiredInference
      };
      const encode = (part: string) => Buffer.from(part).toString("base64url");
      const grantSecret = (id: string, driver: string) =>
        `provider-config-${encode(id)}-${encode(driver)}-${encode(retiredInferenceKey)}`;
      const keep = `provider-env-${encode("claudeAgent")}-${encode("ANTHROPIC_API_KEY")}`;
      const grants = ["codex", "claudeAgent", "pi", "opencode"].map((driver) =>
        grantSecret(driver, driver),
      );
      for (const name of [...grants, keep]) {
        yield* secrets.set(name, new TextEncoder().encode("saved-secret"));
      }
      const traex = { driver: "codex", config: { launchArgs: "-c 'model_provider=traex'" } };
      const claudeEnvironment = [
        { name: "ANTHROPIC_API_KEY", value: "", sensitive: true, valueRedacted: true },
      ];
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          projectSettingsFolded: true,
          providerInstances: {
            codex: {
              driver: "codex",
              enabled: false,
              config: {
                ...retiredInferenceRoute,
                setupMode: retiredInferenceMode,
                homePath: proxyHome,
                launchArgs: `-c 'model_provider="t3proxy"'`,
                binaryPath: "/native/codex",
              },
            },
            claudeAgent: {
              driver: "claudeAgent",
              environment: claudeEnvironment,
              config: {
                ...retiredInferenceRoute,
                setupMode: retiredInferenceMode,
                homePath: "/native/claude",
              },
            },
            pi: { driver: "pi", config: { ...retiredInferenceRoute, binaryPath: "/native/pi" } },
            opencode: {
              driver: "opencode",
              config: { ...retiredInferenceRoute, launchArgs: "--native" },
            },
            codex_work: {
              driver: "codex",
              config: { ...retiredInferenceRoute, setupMode: "existing" },
            },
            codex_traex: traex,
          },
        }),
      );

      const upgraded = yield* service.getSettings;
      const providers: Record<string, unknown> = upgraded.providerInstances;
      assert.deepEqual(providers, {
        codex: { driver: "codex", enabled: false, config: { binaryPath: "/native/codex" } },
        claudeAgent: {
          driver: "claudeAgent",
          environment: [{ ...claudeEnvironment[0], value: "saved-secret", valueRedacted: true }],
          config: { homePath: "/native/claude" },
        },
        pi: { driver: "pi", config: { binaryPath: "/native/pi" } },
        opencode: { driver: "opencode", config: { launchArgs: "--native" } },
        codex_work: { driver: "codex", config: { setupMode: "existing" } },
        codex_traex: traex,
      });
      for (const name of grants) assert.isTrue(Option.isNone(yield* secrets.get(name)));
      assert.isTrue(Option.isSome(yield* secrets.get(keep)));
      const written = yield* fs.readFileString(config.settingsPath);
      assert.notInclude(written, "inference");

      const clean = JSON.stringify(JSON.parse(written), null, 4);
      yield* fs.writeFileString(config.settingsPath, clean);
      const reloaded = yield* Effect.gen(function* () {
        return yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(ManagedPolicy.layerTest())),
        ),
      );
      assert.deepEqual(reloaded, upgraded);
      assert.equal(yield* fs.readFileString(config.settingsPath), clean);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );
  it.effect("rewrites retired CLI account settings once without changing clean bytes", () =>
    Effect.gen(function* () {
      const { settingsPath, stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const retiredCliConfig = { setupMode: "cli" };
      const retiredCliProfile = { shareProfile: false };
      const saved = {
        name: "openai_api_key",
        value: "",
        sensitive: true,
        secret: { provider: "personal", reference: "op://vault/account/key" },
      };
      const retireEnv = (driver: "codex" | "claudeAgent", omit?: string) =>
        (driver === "codex"
          ? [
              "OPENAI_API_KEY",
              "CODEX_API_KEY",
              "OPENAI_BASE_URL",
              "ACCESS_TOKEN",
              "T3CODE_CODEX_LAUNCH_ARGS",
            ]
          : [
              "ANTHROPIC_API_KEY",
              "ANTHROPIC_AUTH_TOKEN",
              "ANTHROPIC_BASE_URL",
              "ANTHROPIC_CUSTOM_HEADERS",
              "CLAUDE_CODE_OAUTH_TOKEN",
              "CLAUDE_CODE_USE_BEDROCK",
              "CLAUDE_CODE_USE_VERTEX",
              "CLAUDE_CODE_USE_FOUNDRY",
            ]
        )
          .filter((name) => name !== omit)
          .map((name) => ({ name, value: "", sensitive: false }));
      const providerInstances = {
        codex_work: {
          driver: "codex",
          environment: [saved, ...retireEnv("codex", "OPENAI_API_KEY")],
          config: {
            homePath: "/native/codex",
            launchArgs: "--native",
            shadowHomePath: path.join(stateDir, "providers", "codex", "codex_work", "cli"),
          },
        },
        codex_shadow: {
          driver: "codex",
          environment: retireEnv("codex"),
          config: {
            shadowHomePath: path.join(stateDir, "providers", "codex", "codex_shadow", "cli"),
          },
        },
        codex_second: {
          driver: "codex",
          environment: retireEnv("codex"),
          config: {
            binaryPath: "/native/bin/codex",
            shadowHomePath: path.join(stateDir, "providers", "codex", "codex_second", "cli"),
          },
        },
        claude_work: {
          driver: "claudeAgent",
          environment: retireEnv("claudeAgent"),
          config: { homePath: path.join(stateDir, "providers", "claude", "claude_work", "cli") },
        },
        claude_second: {
          driver: "claudeAgent",
          environment: retireEnv("claudeAgent"),
          config: {
            binaryPath: "/native/bin/claude",
            homePath: path.join(stateDir, "providers", "claude", "claude_second", "cli"),
          },
        },
        claude_other: { driver: "claudeAgent", config: { binaryPath: "/native/bin/claude" } },
      };
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({
          projectSettingsFolded: true,
          providerInstances: {
            codex_work: {
              driver: "codex",
              environment: [saved],
              config: { ...providerInstances.codex_work.config, ...retiredCliConfig },
            },
            codex_shadow: {
              driver: "codex",
              config: { shadowHomePath: "/native/codex-accounts/work", ...retiredCliConfig },
            },
            codex_second: {
              driver: "codex",
              config: { binaryPath: "/native/bin/codex", ...retiredCliConfig },
            },
            claude_work: {
              driver: "claudeAgent",
              config: {
                ...providerInstances.claude_work.config,
                ...retiredCliConfig,
                ...retiredCliProfile,
              },
            },
            claude_second: {
              driver: "claudeAgent",
              config: { binaryPath: "/native/bin/claude", ...retiredCliConfig },
            },
            claude_other: {
              ...providerInstances.claude_other,
              config: { ...providerInstances.claude_other.config, ...retiredCliProfile },
            },
          },
        }),
      );
      const upgraded = yield* service.getSettings;
      assert.deepEqual<unknown>(upgraded.providerInstances, {
        ...providerInstances,
        codex_work: {
          ...providerInstances.codex_work,
          environment: [
            { name: saved.name, value: saved.secret, sensitive: true },
            ...retireEnv("codex", "OPENAI_API_KEY"),
          ],
        },
      });
      const written = yield* fs.readFileString(settingsPath);
      assert.deepEqual(JSON.parse(written).providerInstances, providerInstances);
      const clean = JSON.stringify(JSON.parse(written), null, 4) + "\n";
      yield* fs.writeFileString(settingsPath, clean);
      const reloaded = yield* Effect.gen(function* () {
        return yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(ManagedPolicy.layerTest())),
        ),
      );
      assert.deepEqual(reloaded, upgraded);
      assert.equal(yield* fs.readFileString(settingsPath), clean);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );
  it.effect("parks a legacy route while preserving its account and credentials", () =>
    Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set("cli-proxy-client-api-key", new TextEncoder().encode("old-stored-key"));
      const routed = ProviderInstanceId.make("codex_work");
      const direct = ProviderInstanceId.make("claude_manual");
      const manual = {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { homePath: "/work/home", customModels: ["vendor/model"] },
        environment: [
          { name: "ANTHROPIC_BASE_URL", value: "https://manual.example", sensitive: false },
        ],
      };
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({
          pstackEnabled: false,
          cliProxy: { addresses: ["https://obsolete.example"], apiKey: "old-inline-key" },
          providerInstances: {
            [routed]: {
              driver: "codex",
              displayName: "Work",
              config: { useCliProxy: true, homePath: "/work/codex", customModels: ["direct"] },
            },
            [direct]: manual,
          },
        }),
      );
      const settings = yield* service.getSettings;
      const instance = settings.providerInstances[routed]!;
      assert.equal(instance.displayName, "Work");
      assert.deepEqual(instance.config, { homePath: "/work/codex", customModels: ["direct"] });
      assert.equal(readProviderPreparationSelection(instance.environment), "legacy-provider-route");
      assert.deepEqual(settings.providerInstances[direct], manual);
      const disk = yield* fs.readFileString(settingsPath);
      assert.notInclude(disk, "useCliProxy");
      const saved = JSON.parse(disk);
      assert.isFalse(saved.pstackEnabled);
      assert.notProperty(settings, "pstackEnabled");
      assert.equal(saved.cliProxy.apiKey, "old-inline-key");
      assert.notInclude(JSON.stringify(settings), "old-inline-key");
      assert.notInclude(JSON.stringify(settings), "obsolete.example");
      const stored = yield* secrets.get("cli-proxy-client-api-key");
      assert.isTrue(Option.isSome(stored));
      if (Option.isSome(stored))
        assert.equal(new TextDecoder().decode(stored.value), "old-stored-key");

      // A later save must not restore an opt-out that the plugin installer already migrated.
      const { pstackEnabled: _retired, ...migrated } = saved;
      yield* fs.writeFileString(settingsPath, JSON.stringify(migrated));
      yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: routed,
        instance: withProviderPreparationSelection(instance, undefined),
      });
      const restored = (yield* service.getSettings).providerInstances[routed]!;
      assert.isUndefined(readProviderPreparationSelection(restored.environment));
      assert.deepEqual(restored.config, instance.config);
      const updated = JSON.parse(yield* fs.readFileString(settingsPath));
      assert.notProperty(updated, "pstackEnabled");
      assert.equal(updated.cliProxy.apiKey, "old-inline-key");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("persists and revokes one Codex tool approval without losing another", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const approval = {
        projectId: ProjectId.make("project-first"),
        instanceId: ProviderInstanceId.make("codex"),
        server: "t3-code-direct",
        tool: "delegate_task",
      } as const;
      const other = { ...approval, projectId: ProjectId.make("project-other") };
      yield* Effect.all(
        [
          service.updateSettings({ rememberCodexMcpToolApproval: approval }),
          service.updateSettings({ rememberCodexMcpToolApproval: other }),
        ],
        { concurrency: "unbounded" },
      );
      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.sameDeepMembers([...saved.codexMcpToolApprovals], [approval, other]);
      const secondTool = { ...approval, tool: "t3_thread_wait" };
      yield* service.updateSettings({ rememberCodexMcpToolApproval: secondTool });
      yield* service.updateSettings({ revokeCodexMcpToolApprovals: [approval, secondTool] });
      const revoked = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.deepEqual(revoked.codexMcpToolApprovals, [other]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("a rapid resume cannot revive a withdrawn call or notify a closed scope", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const watch = service.watchForWithdrawal((settings) =>
        settings.pausePluginGeneration ? "paused" : undefined,
      );
      const closed = yield* Effect.scoped(watch);
      const active = yield* watch;
      yield* service.updateSettings({ pausePluginGeneration: false });
      assert.isFalse(Deferred.isDoneUnsafe(active));
      yield* service.updateSettings({ pausePluginGeneration: true });
      assert.isTrue(Deferred.isDoneUnsafe(active));
      yield* service.updateSettings({ pausePluginGeneration: false });
      assert.strictEqual(yield* Effect.flip(Deferred.await(active)), "paused");
      assert.isFalse(Deferred.isDoneUnsafe(closed));
    }).pipe(Effect.scoped, Effect.provide(layerServerSettings())),
  );

  it.effect("persists and broadcasts model preferences to other connected clients", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const provider = ProviderInstanceId.make("codex_work");
        const patch = {
          favorites: [{ provider, model: "sol" }],
          providerModelPreferences: {
            [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] },
          },
        };
        const changes = yield* service.subscribeChanges;
        yield* service.updateSettings(patch);
        const received = Option.getOrThrow(yield* Stream.runHead(changes));
        assert.deepEqual(received.favorites, patch.favorites);
        assert.deepEqual(received.providerModelPreferences, patch.providerModelPreferences);
        const saved = yield* decodeServerSettingsJson(
          yield* fs.readFileString(config.settingsPath),
        );
        assert.deepEqual(saved.favorites, patch.favorites);
        assert.deepEqual(saved.providerModelPreferences, patch.providerModelPreferences);
        const hidden = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "sol", hidden: true }],
        });
        assert.deepEqual(hidden.providerModelPreferences?.[provider], {
          hiddenModels: ["astra", "sol"],
          modelOrder: ["sol"],
        });
        const shown = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "astra", hidden: false }],
        });
        assert.deepEqual(shown.providerModelPreferences?.[provider], {
          hiddenModels: ["sol"],
          modelOrder: ["sol"],
        });
        assert.deepEqual(
          (yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath)))
            .providerModelPreferences,
          shown.providerModelPreferences,
        );
        yield* service.updateSettings({ favorites: [], providerModelPreferences: {} });

        const migrated = yield* service.updateSettings({ migrateModelPreferences: patch });
        assert.deepEqual(migrated.favorites, []);
        assert.deepEqual(migrated.providerModelPreferences, {});
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("needs execution authority to change the policy a project's threads inherit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const project = ProjectId.make("project");
        const settingsOnly = { allowThreadPolicyDefaultChanges: false };
        yield* service.updateSettings({
          projectSettingsOverrides: {
            [project]: { defaultThreadPolicySelection: "distribution", defaultAutoPull: true },
          },
        });
        // An edit that keeps the selector needs only settings authority.
        yield* service.updateSettings(
          {
            projectSettingsOverrides: {
              [project]: { defaultThreadPolicySelection: "distribution", defaultAutoPull: false },
            },
          },
          settingsOnly,
        );
        // Clearing an override reveals the inherited default, which is also a change.
        for (const patch of [
          { projectSettingsOverrides: { [project]: { defaultAutoPull: false } } },
          { projectSettingsOverrides: { [project]: null } },
          { defaultThreadPolicySelection: "distribution" as const },
        ]) {
          const refused = yield* service.updateSettings(patch, settingsOnly).pipe(Effect.flip);
          assert.strictEqual(refused.operation, "write-thread-policy-default");
        }
        const kept = yield* service.getSettings;
        assert.strictEqual(
          kept.projectSettingsOverrides[project]?.defaultThreadPolicySelection,
          "distribution",
        );
        // An entry built before the policy changed is judged only by the keys it names.
        const stale = { [project]: { defaultThreadPolicySelection: null, defaultAutoPull: true } };
        const saved = yield* service.updateSettings(
          {
            projectSettingsOverrides: stale,
            projectSettingsOverrideKeys: { [project]: ["defaultAutoPull"] },
          },
          settingsOnly,
        );
        assert.deepEqual(saved.projectSettingsOverrides[project], {
          defaultThreadPolicySelection: "distribution",
          defaultAutoPull: true,
        });
        for (const entry of [stale[project]!, null]) {
          const refused = yield* service
            .updateSettings(
              {
                projectSettingsOverrides: { [project]: entry },
                projectSettingsOverrideKeys: { [project]: ["defaultThreadPolicySelection"] },
              },
              settingsOnly,
            )
            .pipe(Effect.flip);
          assert.strictEqual(refused.operation, "write-thread-policy-default");
        }
        assert.deepEqual(
          (yield* service.getSettings).projectSettingsOverrides,
          saved.projectSettingsOverrides,
        );
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("judges a policy change against a policy saved while the write waited", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const project = ProjectId.make("project");
      const save = (
        policy: "distribution" | null,
        options?: { readonly allowThreadPolicyDefaultChanges: boolean },
      ) =>
        service.updateSettings(
          {
            projectSettingsOverrides: { [project]: { defaultThreadPolicySelection: policy } },
            projectSettingsOverrideKeys: { [project]: ["defaultThreadPolicySelection"] },
          },
          options,
        );
      yield* save(null);
      // The second write starts while the policy is still null, then waits for the first.
      const [, refused] = yield* Effect.all(
        [
          save("distribution"),
          save(null, { allowThreadPolicyDefaultChanges: false }).pipe(Effect.flip),
        ],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(refused.operation, "write-thread-policy-default");
      assert.strictEqual(
        (yield* service.getSettings).projectSettingsOverrides[project]
          ?.defaultThreadPolicySelection,
        "distribution",
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );
  describe("thread policy default", () => {
    const project = ProjectId.make("policy-project");
    const policy = (label: string) => ({
      kind: { pluginId: "example/policy", localId: "review", contractVersion: "1" },
      configVersion: 1,
      config: { label },
    });
    const managedDefault = (locked: boolean) => ({
      schemaVersion: 1 as const,
      organization: "Example",
      settings: { defaultThreadPolicySelection: { value: policy("Managed"), locked } },
    });
    const key = "defaultThreadPolicySelection";
    const inProject = (entry: unknown, id: string = project) => ({
      projectSettingsOverrides: { [id]: entry },
    });
    const unrelated = { enableProviderUpdateChecks: "yes" };
    const truncated = '{ "defaultAutoPull": true';
    /** `fault` names what the refusal blames; otherwise `policy` applies. */
    const rows: ReadonlyArray<{
      readonly name: string;
      readonly file: unknown;
      readonly managed?: ManagedPolicyDocument;
      readonly policy?: unknown;
      readonly fault?: string;
    }> = [
      // An accepted file with this retired key is rewritten without it.
      { name: "no policy chosen", file: { ...unrelated, providerPools: {} }, policy: null },
      { name: "legacy section", file: { github: 5, [key]: policy("A") }, policy: policy("A") },
      {
        name: "another project's bad policy",
        file: { [key]: policy("A"), ...inProject({ [key]: { kind: 1 } }, "other") },
        policy: policy("A"),
      },
      { name: "another project's bad entry", file: inProject(5, "other"), policy: null },
      {
        name: "project policy over a bad environment policy",
        file: { [key]: 5, ...inProject({ [key]: policy("B") }) },
        policy: policy("B"),
      },
      {
        name: "project chat over an environment policy",
        file: { ...unrelated, [key]: policy("A"), ...inProject({ [key]: null }) },
        policy: null,
      },
      {
        name: "project without a choice",
        file: { [key]: policy("A"), ...inProject({ defaultRuntimeMode: "yolo" }) },
        policy: policy("A"),
      },
      {
        name: "padded project id",
        file: { ...unrelated, ...inProject({ [key]: policy("B") }, ` ${project} `) },
        policy: policy("B"),
      },
      { name: "truncated", file: truncated, fault: "it is not a valid JSON object" },
      { name: "empty", file: "", fault: "it is not a valid JSON object" },
      { name: "list", file: "[]", fault: "it is not a valid JSON object" },
      { name: "bad environment policy", file: { [key]: { kind: 1 } }, fault: `${key} is` },
      {
        name: "projects is a list",
        file: { projectSettingsOverrides: [] },
        fault: "projectSettingsOverrides is",
      },
      {
        name: "project is a list",
        file: inProject([]),
        fault: `projectSettingsOverrides.${project} is`,
      },
      {
        name: "bad project policy",
        file: { [key]: policy("A"), ...inProject({ [key]: "future" }) },
        fault: `projectSettingsOverrides.${project}.${key} is`,
      },
      {
        name: "managed default",
        file: unrelated,
        managed: managedDefault(false),
        policy: policy("Managed"),
      },
      {
        name: "chat over a managed default",
        file: { ...unrelated, [key]: null },
        managed: managedDefault(false),
        policy: null,
      },
      {
        name: "managed default, truncated",
        file: truncated,
        managed: managedDefault(false),
        fault: "it is not a valid JSON object",
      },
      {
        name: "administrator lock",
        file: { ...unrelated, ...inProject({ [key]: null }) },
        managed: managedDefault(true),
        policy: policy("Managed"),
      },
      {
        name: "administrator lock, truncated",
        file: truncated,
        managed: managedDefault(true),
        policy: policy("Managed"),
      },
    ];
    it.effect.each(rows)("rejected file: $name", ({ file, managed, policy: expected, fault }) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const contents = typeof file === "string" ? file : JSON.stringify(file);
        yield* fs.writeFileString(settingsPath, contents);
        const rejected = yield* service.updateSettings({ defaultAutoPull: true }).pipe(Effect.flip);
        assert.equal(rejected.operation, "read-file");
        const read = service.getThreadPolicyDefault(project);
        if (fault === undefined) assert.deepEqual(yield* read, expected);
        else
          assert.include(
            (yield* Effect.flip(read)).message,
            `settings.json was rejected because ${fault}`,
          );
        assert.equal(yield* fs.readFileString(settingsPath), contents);
      }).pipe(Effect.provide(layerServerSettings(managed))),
    );
    it.effect("an accepted file still yields to an administrator lock", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(settingsPath, JSON.stringify({ [key]: null }));
        assert.deepEqual(yield* service.getThreadPolicyDefault(null), policy("Managed"));
      }).pipe(Effect.provide(layerServerSettings(managedDefault(true)))),
    );
  });
  it.effect("removing a custom provider instance drops the preferences that name it", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const removed = ProviderInstanceId.make("pi_work");
      const kept = ProviderInstanceId.make("codex");
      const projectId = ProjectId.make("project-a");
      yield* service.updateProviderInstance({
        operation: "create",
        instanceId: removed,
        instance: { driver: ProviderDriverKind.make("pi"), enabled: true },
      });
      yield* service.updateSettings({
        favorites: [
          { provider: removed, model: "anthropic/claude-fable-5-2" },
          { provider: kept, model: "sol" },
        ],
        providerModelPreferences: {
          [removed]: { hiddenModels: ["openai/o3"], modelOrder: ["anthropic/claude-fable-5-2"] },
          [kept]: { hiddenModels: ["astra"], modelOrder: [] },
        },
        projectSettingsOverrides: {
          [projectId]: {
            defaultModelSelection: createModelSelection(removed, "anthropic/claude-fable-5-2"),
          },
        },
      });

      const settings = yield* service.updateProviderInstance({
        operation: "remove",
        instanceId: removed,
      });

      assert.isUndefined(settings.providerInstances[removed]);
      assert.deepEqual(settings.favorites, [{ provider: kept, model: "sol" }]);
      assert.deepEqual(settings.providerModelPreferences, {
        [kept]: { hiddenModels: ["astra"], modelOrder: [] },
      });
      assert.isUndefined(settings.projectSettingsOverrides[projectId]?.defaultModelSelection);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads telemetry as off from a settings file that exists but cannot be read", () =>
    Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const savedTier = Effect.map(
        ServerSettingsModule.readServerSettingsFromDisk,
        (settings) => settings.telemetryTier,
      );
      // No file is a first run.
      assert.equal(yield* savedTier, "minimal");
      yield* fs.writeFileString(settingsPath, `{ "telemetryTier": "full" }`);
      assert.equal(yield* savedTier, "full");
      yield* fs.writeFileString(settingsPath, `{ "telemetryTier": "off"`);
      assert.equal(yield* savedTier, "off");
      // A read error is not a missing file: a directory stands in for a file that cannot be read.
      yield* fs.remove(settingsPath);
      yield* fs.makeDirectory(settingsPath);
      assert.equal(yield* savedTier, "off");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-settings-disk-" }),
          ManagedPolicy.layerTest(),
        ),
      ),
    ),
  );

  it.effect("migrates saved token delivery to paragraph buffering without resetting settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        `{
          "responseStreamingMode": "token",
          "enableAgentBrowserAccess": false,
          "projectSettingsOverrides": {
            "legacy": { "responseStreamingMode": "token", "defaultAutoPull": true },
            "buffered": { "responseStreamingMode": "turn" },
            "inherited": { "defaultAutoPull": false }
          }
        }`,
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.deepEqual(settings.projectSettingsOverrides, {
        [ProjectId.make("legacy")]: { responseStreamingMode: "paragraph", defaultAutoPull: true },
        [ProjectId.make("buffered")]: { responseStreamingMode: "turn" },
        [ProjectId.make("inherited")]: { defaultAutoPull: false },
      });

      yield* service.updateSettings({ responseStreamingMode: "turn" });
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "turn");
      assert.deepEqual(persisted.projectSettingsOverrides, settings.projectSettingsOverrides);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("stores no secret provider of an unloaded kind or with a config its kind rejects", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const write = (entry: unknown) =>
        decodeServerSettingsPatch({ secretProviders: { personal: entry } }).pipe(
          Effect.flatMap(service.updateSettings),
          Effect.flip,
        );
      for (const entry of [
        { kind: "one_password", label: "Personal", config: { account: "--help" } },
        { kind: "one_password", label: "Personal" },
        { kind: "openbao", label: "Vault", config: { address: "https://x" } },
      ]) {
        assert.deepInclude(yield* write(entry), { operation: "write-secret-provider" });
      }
      assert.deepStrictEqual((yield* service.getSettings).secretProviders, {});
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("withholds private configuration when a vault validator fails", () => {
    const privateToken = "synthetic-private-vault-token";
    const kind = SecretProviderKind.make("one_password");
    const catalog = SecretProviderCatalog.SecretProviderCatalog.defaultValue();
    const [definition] = catalog.definitions.definitions;
    const faultyDefinition = {
      ...definition!,
      configSchema: Schema.Struct({ account: Schema.String, privateToken: Schema.String }).check(
        Schema.makeFilter((config) => {
          throw new Error(config.privateToken);
        }),
      ),
    };
    return Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const initial = {
        kind,
        label: "Personal",
        config: { account: "my", privateToken },
      };
      const id = SecretProviderId.make("personal");
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({ secretProviders: { [id]: initial } }),
      );
      const error = yield* service
        .updateSettings({
          secretProviders: { [id]: { ...initial, config: { account: "work" } } },
        })
        .pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "ServerSettingsError",
        operation: "write-secret-provider",
      });
      assert.notInclude(JSON.stringify(encodeServerSettingsError(error)), privateToken);
      assert.deepStrictEqual((yield* service.getSettings).secretProviders[id], initial);
    }).pipe(
      Effect.provide(
        layerServerSettings().pipe(
          Layer.provide(
            Layer.succeed(SecretProviderCatalog.SecretProviderCatalog, {
              ...catalog,
              definitions: { definitions: [faultyDefinition], find: () => faultyDefinition },
            }),
          ),
        ),
      ),
    );
  });

  it.effect(
    "edits public vault configuration without losing hidden fields or unavailable provider envelopes",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const personal = SecretProviderId.make("personal");
        const external = SecretProviderId.make("external");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            secretProviders: {
              [personal]: {
                kind: "one_password",
                label: "Personal",
                config: { account: "my", retainedHint: "private-metadata" },
              },
              [external]: {
                kind: "future_vault",
                label: "External",
                config: { privateToken: "private-token" },
              },
            },
          }),
        );
        const current = yield* service.getSettings;
        const visible = ServerSettingsModule.redactServerSettingsForClient(current, {
          secretReferences: true,
        });
        assert.deepStrictEqual(visible.secretProviders[personal]?.config, { account: "my" });
        assert.isUndefined(visible.secretProviders[external]?.config);
        yield* service.updateSettings({
          secretProviders: {
            [personal]: { ...current.secretProviders[personal]!, config: { account: "work" } },
            [external]: visible.secretProviders[external]!,
          },
        });
        const saved = yield* service.getSettings;
        assert.deepStrictEqual(saved.secretProviders[personal]?.config, {
          account: "work",
          retainedHint: "private-metadata",
        });
        assert.deepStrictEqual(saved.secretProviders[external], current.secretProviders[external]);
        const failed = yield* service
          .updateSettings({
            secretProviders: {
              [personal]: {
                ...saved.secretProviders[personal]!,
                config: { account: "other", retainedHint: "overwrite" },
              },
            },
          })
          .pipe(Effect.result);
        assert.equal(failed._tag, "Failure");
        assert.deepStrictEqual(
          (yield* service.getSettings).secretProviders[personal],
          saved.secretProviders[personal],
        );
        const switched = yield* service
          .updateSettings({
            secretProviders: {
              [personal]: visible.secretProviders[external]!,
            },
          })
          .pipe(Effect.result);
        assert.equal(switched._tag, "Failure");
        const persisted = yield* decodeServerSettingsJson(
          yield* fs.readFileString(config.settingsPath),
        );
        assert.deepStrictEqual(persisted.secretProviders, saved.secretProviders);
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("creates secret providers with ids that also name inherited object properties", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const ids = ["constructor", "toString", "valueOf"].map((id) => SecretProviderId.make(id));
      const instances = Object.fromEntries(
        ids.map((id) => [
          id,
          { kind: SecretProviderKind.make("one_password"), label: id, config: { account: "my" } },
        ]),
      );
      yield* service.updateSettings(
        yield* decodeServerSettingsPatch({ secretProviders: instances }),
      );
      const saved = yield* service.getSettings;
      for (const id of ids) {
        assert.isTrue(Object.hasOwn(saved.secretProviders, id));
        assert.deepStrictEqual(saved.secretProviders[id], instances[id]);
      }
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "secret-use fences survive unrelated writes but never restore after relevant replacements",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const secretProviderId = SecretProviderId.make("approval-vault");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const projectId = ProjectId.make("approval-project");
        const selection = { secretProviderId, providerInstanceId, projectId };
        const provider = {
          kind: SecretProviderKind.make("one_password"),
          label: "Personal",
          config: { account: "one" },
        };
        yield* service.updateSettings({ secretProviders: { [secretProviderId]: provider } });
        const original = yield* service.getSecretUseSnapshot(selection);
        // Every write reloads and decodes the file, so this also exercises fresh object allocation.
        yield* service.updateSettings({ enableAgentBrowserAccess: true });
        const unrelated = yield* service.getSecretUseSnapshot(selection);
        assert.equal(unrelated.revision, original.revision);
        assert.notStrictEqual(unrelated.settings, original.settings);
        yield* service.updateSettings({ secretProviders: { [secretProviderId]: provider } });
        const replaced = yield* service.getSecretUseSnapshot(selection);
        assert.notEqual(replaced.revision, original.revision);
        for (const enabled of [false, true]) {
          yield* service.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [providerInstanceId]: { enabled } },
              },
            },
          });
        }
        const restored = yield* service.getSecretUseSnapshot(selection);
        assert.notEqual(restored.revision, replaced.revision);
        const instance = restored.settings.providerInstances[providerInstanceId];
        const disable = {
          operation: "upsert" as const,
          instanceId: providerInstanceId,
          instance: {
            ...(instance ?? { driver: ProviderDriverKind.make("codex") }),
            enabled: false,
          },
        };
        const refused = yield* service
          .updateProviderInstance(
            disable,
            { defaultThreadPolicySelection: "distribution" },
            { allowThreadPolicyDefaultChanges: false },
          )
          .pipe(Effect.flip);
        assert.equal(refused.operation, "write-thread-policy-default");
        assert.equal((yield* service.getSecretUseSnapshot(selection)).revision, restored.revision);
        yield* service.updateProviderInstance(disable);
        yield* service.updateProviderInstance(
          instance === undefined
            ? { operation: "remove", instanceId: providerInstanceId }
            : { operation: "upsert", instanceId: providerInstanceId, instance },
        );
        assert.notEqual(
          (yield* service.getSecretUseSnapshot(selection)).revision,
          restored.revision,
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("saves through a symlinked settings file without replacing the link", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const linkedSettingsPath = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(linkedSettingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(linkedSettingsPath, config.settingsPath);

      yield* service.updateSettings({ responseStreamingMode: "paragraph" });

      assert.equal(yield* fs.readLink(config.settingsPath), linkedSettingsPath);
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(linkedSettingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        observability: { otlpMetricsUrl: "http://localhost:4318/v1/metrics" },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.equal(next.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
      assert.equal(next.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "shows clients saved OTLP URLs redacted and keeps them when the redacted form is saved back",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const tracesUrl = "https://user:otlp-password@otel.example/v1/traces?api_key=otlp-key";
        const metricsUrl = "http://localhost:4318/v1/metrics";
        const saved = yield* serverSettings.updateSettings({
          observability: { otlpTracesUrl: tracesUrl, otlpMetricsUrl: metricsUrl },
        });

        const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        assert.notInclude(JSON.stringify(client), "otlp-password");
        assert.notInclude(JSON.stringify(client), "otlp-key");
        assert.equal(client.observability.otlpMetricsUrl, metricsUrl);
        // The same form the server config reports for a running endpoint, so Settings can compare them.
        assert.equal(client.observability.otlpTracesUrl, redactConfiguredUrl(tracesUrl));

        const echoed = yield* serverSettings.updateSettings({
          observability: client.observability,
        });
        assert.equal(echoed.observability.otlpTracesUrl, tracesUrl);
        assert.equal(echoed.observability.otlpMetricsUrl, metricsUrl);

        const edited = yield* serverSettings.updateSettings({
          observability: { otlpTracesUrl: "https://otel.example/v1/traces" },
        });
        assert.equal(edited.observability.otlpTracesUrl, "https://otel.example/v1/traces");
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an external settings edit that the watcher has not reloaded yet", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "turn" }`,
      });
      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
      });

      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.equal(saved.responseStreamingMode, "turn");
      assert.equal(saved.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "paragraph" }`,
      });
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");
      yield* serverSettings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Kilo",
          config: { agentId: "kilo", distribution: "auto" },
        },
      });

      const afterProviderSave = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(afterProviderSave.responseStreamingMode, "paragraph");
      assert.equal(afterProviderSave.providerInstances[instanceId]?.displayName, "Kilo");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("refuses to save over a settings file it cannot parse", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;
      const raw = `{ "responseStreamingMode": "turn", `;
      yield* fs.writeFileString(config.settingsPath, raw);

      const error = yield* Effect.flip(
        serverSettings.updateSettings({
          observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        }),
      );

      assert.equal(error.operation, "read-file");
      assert.equal(error.settingsPath, config.settingsPath);
      assert.deepEqual(error.fault, { reason: "not-an-object" });
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([false, true])(
    "buffers committed changes before subscription consumption (interrupted=%s)",
    (interrupted) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const committed = yield* Deferred.make<void>();
        const releaseCommit = yield* Deferred.make<void>();
        let settingsPath: string | undefined;
        const gatedFileSystem = FileSystem.FileSystem.of({
          ...fileSystem,
          rename: (from, to) =>
            fileSystem
              .rename(from, to)
              .pipe(
                Effect.tap(() =>
                  to === settingsPath
                    ? Deferred.succeed(committed, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseCommit)),
                      )
                    : Effect.void,
                ),
              ),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
            const config = yield* ServerConfig.ServerConfig;
            yield* serverSettings.getSettings;
            const changes = yield* serverSettings.subscribeChanges;
            settingsPath = config.settingsPath;
            const updating = yield* serverSettings
              .updateSettings({ addProjectBaseDirectory: "~/next" })
              .pipe(Effect.forkChild);
            yield* Deferred.await(committed).pipe(
              Effect.andThen(
                interrupted
                  ? Fiber.interrupt(updating).pipe(Effect.forkChild({ startImmediately: true }))
                  : Effect.void,
              ),
              Effect.ensuring(Deferred.succeed(releaseCommit, undefined)),
            );
            const result = yield* Fiber.await(updating);
            assert.equal(result._tag, interrupted ? "Failure" : "Success");
            const persisted = yield* fileSystem
              .readFileString(config.settingsPath)
              .pipe(Effect.flatMap(decodeServerSettingsJson));
            assert.equal(persisted.addProjectBaseDirectory, "~/next");
            assert.equal(
              (yield* serverSettings.getSettings).addProjectBaseDirectory,
              persisted.addProjectBaseDirectory,
            );
            const firstChange = yield* changes.pipe(Stream.runHead, Effect.timeout("1 second"));
            assert.equal(Option.getOrUndefined(firstChange)?.addProjectBaseDirectory, "~/next");
          }),
        ).pipe(
          Effect.provide(
            layerServerSettings().pipe(
              Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, gatedFileSystem)),
            ),
          ),
        );
      }),
  );

  it.effect("falls back to enabled instance codex after disabling the selection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const writerId = ProviderInstanceId.make("writer");
        const fallbackInstanceId = ProviderInstanceId.make("codex");
        const selection = { instanceId: writerId, model: "claude-sonnet-4-6" };
        const providerInstances = {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [fallbackInstanceId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: {},
          },
          [writerId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: {},
          },
        };

        yield* serverSettings.updateSettings({
          providerInstances,
          textGenerationModelSelection: selection,
        });
        const changes = yield* serverSettings.subscribeChanges;

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            ...providerInstances,
            [writerId]: { ...providerInstances[writerId]!, enabled: false },
          },
        });
        const fallbackSelection = {
          instanceId: fallbackInstanceId,
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
        };
        assert.deepEqual(next.textGenerationModelSelection, fallbackSelection);
        assert.deepEqual(
          (yield* serverSettings.getSettings).textGenerationModelSelection,
          fallbackSelection,
        );
        const change = Option.getOrUndefined(yield* Stream.runHead(changes));
        assert.deepEqual(change?.textGenerationModelSelection, fallbackSelection);

        const persisted = yield* fileSystem
          .readFileString(serverConfig.settingsPath)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings))));
        assert.deepEqual(persisted.textGenerationModelSelection, selection);

        const restored = yield* serverSettings.updateSettings({ providerInstances });
        assert.deepEqual(restored.textGenerationModelSelection, selection);
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("skips explicitly disabled default instances when choosing a fallback", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
        },
      });

      assert.equal(next.textGenerationModelSelection.instanceId, "claudeAgent");
      assert.equal(next.textGenerationModelSelection.model, "claude-haiku-5-5");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves customized legacy provider settings into default instances on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          addProjectBaseDirectory: "~/Development",
          providers: {
            codex: { binaryPath: "/opt/guard/bin/codex" },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            grok: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances, {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { binaryPath: "/opt/guard/bin/codex" },
        },
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      });

      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.equal(persisted.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(persisted.providerInstances.codex, {
        driver: "codex",
        config: { binaryPath: "/opt/guard/bin/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads settings secrets once per settings change", () => {
    let reads = 0;
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        get: (name: string) =>
          Effect.suspend(() => {
            reads++;
            return store.get(name);
          }),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(layerSecret),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3code-settings-secret-cache-test-" }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_cached");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const save = (value: string) =>
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value, sensitive: true }],
              config: {},
            },
          },
        });
      const token = service.getSettings.pipe(
        Effect.map((settings) => settings.providerInstances[instanceId]?.environment?.[0]?.value),
      );
      yield* save("sk-first");
      reads = 0;
      assert.equal(yield* token, "sk-first");
      assert.equal(yield* token, "sk-first");
      assert.equal(reads, 0);
      yield* save("sk-second");
      assert.equal(yield* token, "sk-second");
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect.each(
    [
      {
        label: "preserves an inline secret on a redacted settings save",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "inline-test-token",
      },
      {
        label: "preserves the effective last inline secret when names are duplicated",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "last-inline-test-token",
        duplicate: true,
      },
      {
        label: "replaces an inline secret with an explicit value",
        variable: { name: "API_TOKEN", value: "replacement-test-token", sensitive: true },
        expected: "replacement-test-token",
      },
      {
        label: "clears an inline secret with an explicit empty value",
        variable: { name: "API_TOKEN", value: "", sensitive: true },
        expected: "",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )("%s", ([, { variable, expected, duplicate }]) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        duplicate
          ? '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true},{"name":"API_TOKEN","value":"last-inline-test-token","sensitive":true}],"config":{}}}}'
          : '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}',
      );
      const initial = yield* serverSettings.getSettings;
      assert.equal(
        initial.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Renamed provider",
            environment: duplicate ? [variable, variable] : [variable],
            config: {},
          },
        },
      });
      assert.equal(next.providerInstances[instanceId]?.environment?.[0]?.value, expected);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "inline-test-token");
      assert.notInclude(raw, "replacement-test-token");

      const reloaded = yield* Effect.gen(function* () {
        const fresh = yield* ServerSettingsModule.ServerSettingsService;
        return yield* fresh.getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(
            Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
          ),
        ),
      );
      assert.equal(reloaded.providerInstances[instanceId]?.environment?.[0]?.value, expected);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "uses the same secret lifecycle for provider config, environment, host tokens, and quota keys",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const instanceId = ProviderInstanceId.make("antigravity_secrets");
        const saved = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { apiKey: "config-secret" },
              environment: [
                { name: "API_TOKEN", value: "env-secret", sensitive: true },
                { name: "BASE_URL", value: "https://example.test", sensitive: false },
              ],
            },
          },
          sourceControlHosts: {
            github: { tokens: { "github.com": "github-secret" } },
            bitbucket: { email: "me@example.test", accessToken: "bitbucket-secret" },
            gitcafe: { token: "gitcafe-secret" },
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("hub")]: {
              kind: "cliproxy",
              url: "https://hub.example.test",
              managementKey: "quota-secret",
              enabled: true,
            },
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas",
              label: "Expo Simulators",
              accessToken: "expo-secret",
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
        });
        const values = [
          "config-secret",
          "env-secret",
          "github-secret",
          "bitbucket-secret",
          "gitcafe-secret",
          "quota-secret",
          "expo-secret",
        ];
        const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        const disk = yield* fs.readFileString(config.settingsPath);
        for (const value of values) {
          assert.include(JSON.stringify(saved), value);
          assert.notInclude(JSON.stringify(client), value);
          assert.notInclude(disk, value);
        }
        assert.include(JSON.stringify(client), "https://example.test");
        assert.include(JSON.stringify(client), "me@example.test");
        const echoed = yield* service.updateSettings({
          providerInstances: client.providerInstances,
          sourceControlHosts: client.sourceControlHosts,
          usageLimitSources: client.usageLimitSources,
          easDeviceHosts: client.easDeviceHosts,
        });
        for (const value of values) assert.include(JSON.stringify(echoed), value);
        const renamed = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...client.providerInstances[instanceId]!, displayName: "Renamed" },
        });
        assert.propertyVal(
          renamed.providerInstances[instanceId]?.config,
          "apiKey",
          "config-secret",
        );

        for (const apiKey of ["replacement-secret", ""]) {
          const changed = yield* service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { ...client.providerInstances[instanceId]!, config: { apiKey } },
          });
          assert.propertyVal(changed.providerInstances[instanceId]?.config, "apiKey", apiKey);
          const redacted = ServerSettingsModule.redactServerSettingsForClient(changed, {
            secretReferences: true,
          });
          assert.propertyVal(
            redacted.providerInstances[instanceId]?.config,
            "apiKey",
            apiKey ? "••••••" : "",
          );
        }

        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: saved.providerInstances[instanceId]!,
        });

        const secretNames = [
          "provider-config-YW50aWdyYXZpdHlfc2VjcmV0cw-YW50aWdyYXZpdHk-YXBpS2V5",
          "provider-env-YW50aWdyYXZpdHlfc2VjcmV0cw-QVBJX1RPS0VO",
          sourceControlHostSecretName({
            kind: "github",
            field: "tokens",
            serverHost: "github.com",
          }),
          sourceControlHostSecretName({
            kind: "bitbucket",
            field: "accessToken",
            serverHost: null,
          }),
          sourceControlHostSecretName({ kind: "gitcafe", field: "token", serverHost: null }),
          "usage-limit-source-aHVi",
        ];
        for (const name of secretNames) {
          assert.isTrue(Option.isSome(yield* store.get(name)), name);
        }
        const secret = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Antigravity/token",
        };
        const referenced = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            ...client.providerInstances[instanceId]!,
            environment: [
              { name: "API_TOKEN", value: secret, sensitive: true, valueRedacted: true },
            ],
          },
        });
        assert.isTrue(Option.isNone(yield* store.get(secretNames[1]!)));
        assert.deepEqual(
          ServerSettingsModule.redactServerSettingsForClient(referenced, { secretReferences: true })
            .providerInstances[instanceId]?.environment,
          [{ name: "API_TOKEN", value: secret, sensitive: true }],
        );
        yield* service.updateSettings({
          providerInstances: {},
          sourceControlHosts: {
            github: { tokens: {} },
            bitbucket: { accessToken: "" },
            gitcafe: { token: "" },
          },
          usageLimitSources: { [UsageLimitSourceId.make("hub")]: null },
        });
        for (const name of secretNames) {
          assert.isTrue(Option.isNone(yield* store.get(name)));
        }
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves saved provider credentials to the secret store when settings load", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            antigravity: { driver: "antigravity", config: { apiKey: "legacy-api-key" } },
            opencode: {
              driver: "opencode",
              config: { serverUrl: "http://127.0.0.1:4096", serverPassword: "legacy-password" },
            },
          },
        }),
      );
      const saved = yield* service.getSettings;
      const opencode = ProviderInstanceId.make("opencode");
      assert.propertyVal(
        saved.providerInstances[ProviderInstanceId.make("antigravity")]?.config,
        "apiKey",
        "legacy-api-key",
      );
      assert.propertyVal(
        saved.providerInstances[opencode]?.config,
        "serverPassword",
        "legacy-password",
      );
      const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      for (const value of ["legacy-api-key", "legacy-password"]) {
        assert.notInclude(yield* fs.readFileString(config.settingsPath), value);
        assert.notInclude(JSON.stringify(client), value);
      }
      const clientConfig = client.providerInstances[opencode]?.config as Record<string, unknown>;
      const edited = yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: opencode,
        instance: {
          ...client.providerInstances[opencode]!,
          config: { ...clientConfig, binaryPath: "/opt/opencode" },
        },
      });
      assert.deepInclude(edited.providerInstances[opencode]?.config, {
        binaryPath: "/opt/opencode",
        serverPassword: "legacy-password",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    { kind: "contributedProvider", available: true },
    { kind: "contributedProvider", available: false },
    { kind: "cursor", available: true },
    { kind: "cursor", available: false },
  ] as const)(
    "retains a contributed credential on the server while redacting it (%j)",
    ({ kind, available }) =>
      Effect.gen(function* () {
        const { driverKind, selection, remote } = contributedProviderFixture(kind);
        const loaded = yield* loadProviderPlugins(selection, () => Promise.resolve(remote));
        assert.isTrue(loaded.providerPlugins[0]?.available);

        const catalog = available
          ? loaded
          : yield* loadProviderPlugins(selection, () =>
              Promise.reject(new Error("artifact unavailable")),
            );

        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const { settingsPath } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const instance = ProviderInstanceId.make("contributed");
          yield* fs.writeFileString(
            settingsPath,
            JSON.stringify({
              providerInstances: {
                [instance]: {
                  driver: driverKind,
                  config: { apiKey: "contributed-key" },
                },
              },
            }),
          );

          const saved = yield* service.getSettings;
          assert.propertyVal(
            saved.providerInstances[instance]?.config,
            "apiKey",
            "contributed-key",
          );
          const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
            secretReferences: true,
          });
          assert.deepInclude(client.providerInstances[instance]?.config, {
            apiKey: SECRET_REDACTED,
          });
          assert.notInclude(JSON.stringify(client), "contributed-key");
          assert.notInclude(yield* fs.readFileString(settingsPath), "contributed-key");

          const reloaded = yield* Effect.gen(function* () {
            const fresh = yield* ServerSettingsModule.ServerSettingsService;
            return yield* fresh.getSettings;
          }).pipe(
            Effect.provide(
              Layer.fresh(ServerSettingsModule.layer).pipe(
                Layer.provide(ManagedPolicy.layerTest()),
              ),
            ),
          );
          assert.propertyVal(
            reloaded.providerInstances[instance]?.config,
            "apiKey",
            "contributed-key",
          );
        }).pipe(
          Effect.provide(layerServerSettingsWithSecrets()),
          Effect.provideService(ProviderDriverCatalog, catalog),
        );
      }),
  );

  it.effect(
    "keeps a contributed driver's secret fields classified after a cold start without its artifact",
    () => {
      const config = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3code-cold-start-secrets-test-",
      });
      return Effect.gen(function* () {
        const { driverKind, selection, remote } = contributedProviderFixture("contributedProvider");
        // A previous run loaded the plugin and recorded what it owns, and which of its config
        // fields are secrets, in the ledger.
        const previous = yield* loadProviderPlugins(selection, () => Promise.resolve(remote));
        yield* reserveProviderOwnership(selection, previous.owners);
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const ledger = yield* fs.readFileString(`${stateDir}/provider-plugin-owners.json`);
        assert.deepInclude(JSON.parse(ledger), {
          pluginId: "example/contributed",
          localId: "contributedProvider",
          driverKind,
          secretFields: ["apiKey"],
        });

        // This run starts with the artifact unavailable; only the ledger survives. The catalog
        // layer restores the ledger's classification before any settings are read or written.
        const owners = yield* reserveProviderOwnership(selection);
        restoreProviderSecretFields(owners);
        const catalog = yield* loadProviderPlugins(selection, () =>
          Promise.reject(new Error("artifact unavailable")),
        );
        assert.isFalse(catalog.providerPlugins[0]?.available);

        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const { settingsPath } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const instance = ProviderInstanceId.make("cold-start");
          const saved = yield* service.updateSettings({
            providerInstances: {
              [instance]: { driver: driverKind, config: { apiKey: "cold-start-key" } },
            },
          });
          assert.propertyVal(saved.providerInstances[instance]?.config, "apiKey", "cold-start-key");
          const stored = yield* fs.readFileString(settingsPath);
          assert.notInclude(stored, "cold-start-key");
          const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
            secretReferences: true,
          });
          assert.deepInclude(client.providerInstances[instance]?.config, {
            apiKey: SECRET_REDACTED,
          });
        }).pipe(
          Effect.provide(layerServerSettingsWithSecrets()),
          Effect.provideService(ProviderDriverCatalog, catalog),
        );
      }).pipe(Effect.provide(config));
    },
  );

  it.effect(
    "keeps source control host secrets in the secret store and tells clients only that one is set",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;

        const saved = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { email: "me@example.com", accessToken: "bb-access" },
            github: { tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.deepEqual(saved.sourceControlHosts.bitbucket, {
          email: "me@example.com",
          accessToken: "bb-access",
        });
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        for (const secret of ["bb-access", "ghp_dotcom", "ghp_ghe"]) assert.notInclude(raw, secret);
        assert.include(raw, "me@example.com");

        const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        }).sourceControlHosts;
        assert.equal(forClient.bitbucket?.email, "me@example.com");
        assert.notInclude(String(forClient.bitbucket?.accessToken), "bb-access");
        assert.isAbove(String(forClient.bitbucket?.accessToken).length, 0);

        yield* serverSettings.updateSettings({ sourceControlHosts: forClient });
        yield* serverSettings.updateSettings({
          sourceControlHosts: { bitbucket: { email: "other@example.com" } },
        });
        const kept = (yield* serverSettings.getSettings).sourceControlHosts;
        assert.deepEqual(kept.bitbucket, { email: "other@example.com", accessToken: "bb-access" });
        assert.deepEqual(kept.github?.tokens, {
          "github.com": "ghp_dotcom",
          "ghe.acme.test": "ghp_ghe",
        });

        const cleared = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: "" },
            github: {
              tokens: {
                "github.com": "",
                "ghe.acme.test": (forClient.github!.tokens as Record<string, string>)[
                  "ghe.acme.test"
                ],
              },
            },
          },
        });
        assert.equal(cleared.sourceControlHosts.bitbucket?.accessToken, "");
        const stored = (kind: string, field: string, serverHost: string | null) =>
          secrets.get(sourceControlHostSecretName({ kind, field, serverHost }));
        assert.isTrue(Option.isNone(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));

        const reference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Bitbucket/token",
        };
        const gitHubReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/GitHub/token",
        };
        yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: "bb-access" },
            github: { tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.isTrue(Option.isSome(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "github.com")));
        const referenced = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: reference },
            github: { tokens: { "github.com": gitHubReference, "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.deepEqual(referenced.sourceControlHosts.bitbucket?.accessToken, reference);
        assert.isTrue(Option.isNone(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
        const redacted = ServerSettingsModule.redactServerSettingsForClient(referenced, {
          secretReferences: true,
        }).sourceControlHosts;
        assert.deepEqual(redacted.bitbucket?.accessToken, reference);
        const tokens = redacted.github?.tokens as Record<string, unknown>;
        assert.deepEqual(tokens["github.com"], gitHubReference);
        assert.notEqual(tokens["ghe.acme.test"], "ghp_ghe");

        // A client that cannot decode references sees saved secrets and can send them back.
        const usageReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Hub/key",
        };
        const easReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Expo/token",
        };
        const simlockReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Simlock/token",
        };
        const antigravityReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Gemini/key",
        };
        const openCodeReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/OpenCode/password",
        };
        const antigravity = ProviderInstanceId.make("antigravity");
        const openCode = ProviderInstanceId.make("opencode");
        const hub = UsageLimitSourceId.make("hub");
        const quota = UsageLimitSourceId.make("quota");
        const router = ProviderInstanceId.make("openrouter");
        const withUsage = yield* serverSettings.updateSettings({
          cloudSpeechCredentials: {
            openai: usageReference,
            xai: "literal-fixture",
            elevenlabs: usageReference,
          },
          textGenerators: {
            [router]: {
              kind: "openaiCompatible",
              baseUrl: "https://openrouter.ai/api/v1",
              apiKey: usageReference,
              enabled: true,
            },
          },
          usageLimitSources: {
            [hub]: {
              kind: "cliproxy",
              url: "https://hub.test",
              managementKey: usageReference,
              enabled: true,
            },
            [quota]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "",
              enabled: true,
            },
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas",
              label: "Expo Simulators",
              accessToken: easReference,
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
          simlockDeviceHosts: [
            {
              kind: "simlock",
              id: "pool",
              label: "Device pool",
              gatewayUrl: "https://simlock.test:4700",
              agentToken: simlockReference,
              maxLeases: 2,
              maxLeaseMinutes: 60,
            },
          ],
          providerInstances: {
            [antigravity]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { authMethod: "gemini-api-key", apiKey: antigravityReference },
            },
            [openCode]: {
              driver: ProviderDriverKind.make("opencode"),
              config: { serverUrl: "http://127.0.0.1:4096", serverPassword: openCodeReference },
            },
          },
        });
        const legacy = ServerSettingsModule.redactServerSettingsForClient(withUsage, {
          secretReferences: false,
        });
        assert.notInclude(JSON.stringify(legacy), "op://");
        assert.deepEqual(legacy.cloudSpeechCredentials, {
          openai: SECRET_REDACTED,
          xai: SECRET_REDACTED,
          openrouter: "",
          elevenlabs: SECRET_REDACTED,
        });
        assert.equal(legacy.sourceControlHosts.bitbucket?.accessToken, SECRET_REDACTED);
        assert.equal(legacy.usageLimitSources[hub]?.managementKey, SECRET_REDACTED);
        assert.deepEqual(
          Object.keys(
            decodePreHttpUsageLimitSources(encodeServerSettings(legacy).usageLimitSources),
          ),
          [hub],
        );
        assert.equal(
          ServerSettingsModule.redactServerSettingsForClient(withUsage, {
            secretReferences: false,
            httpUsageLimitSources: true,
          }).usageLimitSources[quota]?.kind,
          "http",
        );
        assert.equal(legacy.textGenerators[router]?.apiKey, SECRET_REDACTED);
        assert.equal(legacy.easDeviceHosts[0]?.accessToken, SECRET_REDACTED);
        assert.equal(legacy.simlockDeviceHosts[0]?.agentToken, SECRET_REDACTED);
        const configOf = (settings: ServerSettings, id: ProviderInstanceId) =>
          settings.providerInstances[id]?.config as Record<string, unknown> | undefined;
        assert.equal(configOf(legacy, antigravity)?.apiKey, SECRET_REDACTED);
        assert.equal(configOf(legacy, openCode)?.serverPassword, SECRET_REDACTED);
        const echoed = yield* serverSettings.updateSettings({
          cloudSpeechCredentials: legacy.cloudSpeechCredentials,
          sourceControlHosts: legacy.sourceControlHosts,
          usageLimitSources: legacy.usageLimitSources,
          textGenerators: legacy.textGenerators,
          easDeviceHosts: legacy.easDeviceHosts,
          simlockDeviceHosts: legacy.simlockDeviceHosts,
          providerInstances: legacy.providerInstances,
        });
        assert.deepEqual(echoed.sourceControlHosts.bitbucket?.accessToken, reference);
        assert.deepEqual(echoed.sourceControlHosts.github?.tokens, {
          "github.com": gitHubReference,
          "ghe.acme.test": "ghp_ghe",
        });
        assert.deepEqual(echoed.usageLimitSources[hub]?.managementKey, usageReference);
        assert.equal(echoed.usageLimitSources[quota]?.kind, "http");
        assert.deepEqual(echoed.textGenerators[router]?.apiKey, usageReference);
        assert.deepEqual(echoed.cloudSpeechCredentials, {
          openai: usageReference,
          xai: "literal-fixture",
          openrouter: "",
          elevenlabs: usageReference,
        });
        assert.deepEqual(echoed.easDeviceHosts[0]?.accessToken, easReference);
        assert.deepEqual(echoed.simlockDeviceHosts[0]?.agentToken, simlockReference);
        assert.deepEqual(configOf(echoed, antigravity)?.apiKey, antigravityReference);
        assert.deepEqual(configOf(echoed, openCode)?.serverPassword, openCodeReference);
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
        // A saved token goes only to the gateway it was saved for, however it is echoed.
        const moved = (agentToken: SimlockDeviceHostConfig["agentToken"]) =>
          serverSettings.updateSettings({
            simlockDeviceHosts: [
              {
                ...echoed.simlockDeviceHosts[0]!,
                gatewayUrl: "https://elsewhere.test",
                agentToken,
              },
            ],
          });
        assert.equal((yield* moved(SECRET_REDACTED)).simlockDeviceHosts[0]?.agentToken, "");
        yield* serverSettings.updateSettings({ simlockDeviceHosts: echoed.simlockDeviceHosts });
        assert.equal((yield* moved(simlockReference)).simlockDeviceHosts[0]?.agentToken, "");
        assert.equal(
          (yield* moved("typed-token")).simlockDeviceHosts[0]?.agentToken,
          "typed-token",
        );
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("a kept secret is dropped when the address it is sent to changes", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const openCode = ProviderInstanceId.make("opencode");
      const hub = UsageLimitSourceId.make("hub");
      const router = ProviderInstanceId.make("openrouter");
      const reference = {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/Hub/key",
      };
      const patch = (input: {
        readonly serverUrl: string;
        readonly hubUrl: string;
        readonly baseUrl: string;
        readonly secret: SettingsSecretValue;
      }) => ({
        providerInstances: {
          [openCode]: {
            driver: ProviderDriverKind.make("opencode"),
            config: { serverUrl: input.serverUrl, serverPassword: input.secret },
          },
        },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy" as const,
            url: input.hubUrl,
            managementKey: input.secret,
            enabled: true,
          },
        },
        textGenerators: {
          [router]: {
            kind: "openaiCompatible" as const,
            baseUrl: input.baseUrl,
            apiKey: input.secret,
            enabled: true,
          },
        },
      });
      const saved = {
        serverUrl: "http://127.0.0.1:4096",
        hubUrl: "https://hub.test",
        baseUrl: "https://router.test/v1",
      };
      const elsewhere = {
        serverUrl: "http://elsewhere.test:4096",
        hubUrl: "https://elsewhere.test",
        baseUrl: "https://elsewhere.test/v1",
      };
      const secrets = (settings: ServerSettings) => [
        (settings.providerInstances[openCode]?.config as { serverPassword?: unknown } | undefined)
          ?.serverPassword,
        settings.usageLimitSources[hub]?.managementKey,
        settings.textGenerators[router]?.apiKey,
      ];
      const kept = (secret: SettingsSecretValue) => [secret, secret, secret];
      yield* decodeServerSettingsPatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));

      yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...saved, secret: SECRET_REDACTED }))),
        kept("saved-fixture"),
      );
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...elsewhere, secret: SECRET_REDACTED }))),
        kept(""),
      );
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...saved, secret: "typed-fixture" }))),
        kept("typed-fixture"),
      );

      yield* service.updateSettings(patch({ ...saved, secret: reference }));
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...elsewhere, secret: reference }))),
        kept(""),
      );

      const sameAddress = [
        {
          serverUrl: "http://127.0.0.1:4096/",
          hubUrl: "https://hub.test//",
          baseUrl: "https://router.test/v1/",
        },
        {
          serverUrl: "HTTP://127.0.0.1:4096",
          hubUrl: "https://HUB.test:443",
          baseUrl: "https://Router.test/v1//",
        },
      ];
      const otherAddress = [
        {
          serverUrl: "http://127.0.0.1:4097",
          hubUrl: "https://hub.test:8443",
          baseUrl: "https://router.test:8443/v1",
        },
        {
          serverUrl: "https://127.0.0.1:4096",
          hubUrl: "http://hub.test",
          baseUrl: "http://router.test/v1",
        },
        {
          serverUrl: "http://127.0.0.1:4096/api",
          hubUrl: "https://hub.test/api/",
          baseUrl: "https://router.test/V1",
        },
        {
          serverUrl: "http://127.0.0.1:4096/?team=a",
          hubUrl: "https://hub.test?team=a",
          baseUrl: "https://router.test/v1/v1/",
        },
      ];
      for (const [addresses, expected] of [
        [sameAddress, kept("saved-fixture")],
        [otherAddress, kept("")],
      ] as const) {
        for (const address of addresses) {
          yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
          assert.deepEqual(
            secrets(yield* service.updateSettings(patch({ ...address, secret: SECRET_REDACTED }))),
            expected,
            JSON.stringify(address),
          );
        }
      }
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("removing a secret provider unsets every field that read from it", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const personal = (reference: string) => ({
        provider: SecretProviderId.make("personal"),
        reference: `op://Private/${reference}`,
      });
      const work = { provider: SecretProviderId.make("work"), reference: "op://Work/token" };
      const instanceId = ProviderInstanceId.make("antigravity_refs");
      const hub = UsageLimitSourceId.make("hub");
      yield* decodeServerSettingsPatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
          work: { kind: "one_password", label: "Work", config: { account: "work" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));
      yield* service.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [
              { name: "API_TOKEN", value: personal("Antigravity/env"), sensitive: true },
              { name: "WORK_TOKEN", value: work, sensitive: true },
              { name: "PLAIN", value: "kept", sensitive: false },
            ],
          },
        },
        sourceControlHosts: {
          bitbucket: { accessToken: personal("Bitbucket/token") },
          github: { tokens: { "github.com": personal("GitHub/token"), "ghe.acme.test": work } },
        },
        cloudSpeechCredentials: { openai: personal("Voice/key"), xai: work },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: personal("Hub/key"),
            enabled: true,
          },
        },
        easDeviceHosts: [
          {
            kind: "eas",
            id: "eas",
            label: "Expo Simulators",
            accessToken: personal("Expo/token"),
            maxSessionMinutes: 30,
            idleMinutes: 10,
            maxConcurrentSessions: 2,
          },
        ],
      });

      // An older client's save echoes a reference it cannot decode as the redacted marker.
      const removed = yield* service.updateSettings({
        secretProviders: { [SecretProviderId.make("personal")]: null },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: SECRET_REDACTED,
            enabled: true,
          },
        },
      });
      assert.notInclude(JSON.stringify(removed), "op://Private");
      assert.deepEqual(removed.providerInstances[instanceId]?.environment, [
        { name: "WORK_TOKEN", value: work, sensitive: true },
        { name: "PLAIN", value: "kept", sensitive: false },
      ]);
      assert.equal(removed.sourceControlHosts.bitbucket?.accessToken, "");
      assert.deepEqual(removed.sourceControlHosts.github?.tokens, {
        "github.com": "",
        "ghe.acme.test": work,
      });
      assert.equal(removed.usageLimitSources[hub]?.managementKey, "");
      assert.deepEqual(removed.cloudSpeechCredentials, {
        openai: "",
        xai: work,
        openrouter: "",
        elevenlabs: "",
      });
      assert.equal(removed.easDeviceHosts[0]?.accessToken, "");
      assert.deepEqual(Object.keys(removed.secretProviders), ["work"]);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("knows every strictly decoded field that can hold a secret reference", () =>
    Effect.sync(() => {
      // Shipped clients decode these as strings. Each must be covered by the older-client case above.
      assert.deepEqual(strictSecretReferencePaths(ServerSettings.ast), [
        "cloudSpeechCredentials.openai",
        "cloudSpeechCredentials.xai",
        "cloudSpeechCredentials.openrouter",
        "cloudSpeechCredentials.elevenlabs",
        "easDeviceHosts.[].accessToken",
        "simlockDeviceHosts.[].agentToken",
        "usageLimitSources.*.managementKey",
        "textGenerators.*.apiKey",
      ]);
    }),
  );

  it.effect(
    "keeps MCP server secrets in the secret store for the environment and each project",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const projectId = ProjectId.make("project-mcp");
        const stdio = (token: string) => ({
          enabled: true,
          transport: {
            type: "stdio" as const,
            command: "npx",
            args: ["-y", "@supabase/mcp-server-supabase"],
            env: [
              { name: "SUPABASE_ACCESS_TOKEN", value: token, sensitive: true },
              { name: "READ_ONLY", value: "true", sensitive: false },
            ],
          },
        });

        const saved = yield* serverSettings.updateSettings({
          mcpServers: { supabase: stdio("env-token") },
          projectSettingsOverrides: {
            [projectId]: { mcpServers: { supabase: stdio("project-token") } },
          },
        });
        // The server reads real values.
        const envVars = (settings: typeof saved, scope: "env" | "project") => {
          const server =
            scope === "env"
              ? settings.mcpServers.supabase
              : settings.projectSettingsOverrides[projectId]?.mcpServers?.supabase;
          return server?.transport?.type === "stdio" ? server.transport.env : [];
        };
        assert.equal(envVars(saved, "env")[0]?.value, "env-token");
        assert.equal(envVars(saved, "project")[0]?.value, "project-token");

        // Neither the file nor a client sees them; plain values stay readable.
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.notInclude(raw, "env-token");
        assert.notInclude(raw, "project-token");
        const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        assert.deepEqual(envVars(forClient, "env"), [
          { name: "SUPABASE_ACCESS_TOKEN", value: "", sensitive: true, valueRedacted: true },
          { name: "READ_ONLY", value: "true", sensitive: false },
        ]);
        assert.equal(envVars(forClient, "project")[0]?.value, "");

        // Echoing the redacted server back (an edit that changed only args) keeps its secret.
        const echoed = forClient.mcpServers.supabase!;
        yield* serverSettings.updateSettings({
          mcpServers: {
            supabase: {
              ...echoed,
              transport: { ...echoed.transport, args: ["--read-only"] } as never,
            },
          },
        });
        assert.equal(envVars(yield* serverSettings.getSettings, "env")[0]?.value, "env-token");

        // Removing the environment server drops its secret, not the project's.
        const removed = yield* serverSettings.updateSettings({ mcpServers: { supabase: null } });
        assert.isUndefined(removed.mcpServers.supabase);
        assert.equal(envVars(removed, "project")[0]?.value, "project-token");
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps an MCP server's OAuth client secret in the secret store", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const gmail = (clientSecret: {
        value: string;
        sensitive: boolean;
        valueRedacted?: boolean;
      }) => ({
        enabled: true,
        transport: {
          type: "http" as const,
          url: "https://gmailmcp.googleapis.com/mcp/v1",
          headers: [],
          oauth: { clientId: "client-id", clientSecret },
        },
      });
      const secretOf = (settings: { mcpServers: Record<string, unknown> }) =>
        (settings.mcpServers.gmail as ReturnType<typeof gmail>).transport.oauth.clientSecret;

      const saved = yield* serverSettings.updateSettings({
        mcpServers: { gmail: gmail({ value: "oauth-secret", sensitive: true }) },
      });
      assert.equal(secretOf(saved).value, "oauth-secret");
      assert.notInclude(
        yield* fileSystem.readFileString(serverConfig.settingsPath),
        "oauth-secret",
      );
      const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      assert.deepEqual(secretOf(forClient), { value: "", sensitive: true, valueRedacted: true });

      // Sending the redacted server back keeps the secret.
      yield* serverSettings.updateSettings({ mcpServers: { gmail: gmail(secretOf(forClient)) } });
      assert.equal(secretOf(yield* serverSettings.getSettings).value, "oauth-secret");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves an MCP secret when its server or variable is renamed", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* serverSettings.updateSettings({
        mcpServers: {
          supabase: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "npx",
              args: [],
              env: [{ name: "SUPABASE_TOKEN", value: "token", sensitive: true }],
            },
          },
        },
      });

      // The client renames both and sends the secret back redacted.
      const renamed = yield* serverSettings.updateSettings({
        mcpServers: {
          supabase: null,
          db: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "npx",
              args: [],
              env: [
                {
                  name: "SUPABASE_ACCESS_TOKEN",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                  storedAs: { server: "supabase", variable: "SUPABASE_TOKEN" },
                },
              ],
            },
          },
        },
      });

      const db = renamed.mcpServers.db?.transport;
      assert.equal(db?.type === "stdio" ? db.env[0]?.value : undefined, "token");
      // Only the new name holds it, and storedAs is not saved.
      const secretName = (server: string, variable: string) =>
        `mcp-env-${Buffer.from(server).toString("base64url")}-env-${Buffer.from(variable).toString("base64url")}`;
      assert.isTrue(Option.isNone(yield* secrets.get(secretName("supabase", "SUPABASE_TOKEN"))));
      assert.isTrue(Option.isSome(yield* secrets.get(secretName("db", "SUPABASE_ACCESS_TOKEN"))));
      const forClient = ServerSettingsModule.redactServerSettingsForClient(renamed, {
        secretReferences: true,
      });
      const echoed = forClient.mcpServers.db?.transport;
      assert.notProperty(echoed?.type === "stdio" ? echoed.env[0] : {}, "storedAs");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("sets one MCP server in a project's overrides and keeps the rest of the entry", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const project = ProjectId.make("project-app");
      const linear = {
        enabled: true,
        transport: {
          type: "http" as const,
          url: "https://mcp.linear.app/mcp",
          headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
        },
      };
      yield* serverSettings.updateSettings({
        projectSettingsOverrides: {
          [project]: { defaultAutoPull: false, mcpServers: { linear } },
        },
      });

      const saved = yield* serverSettings.updateProjectMcpServer(project, "docs", {
        enabled: false,
      });

      assert.deepStrictEqual(saved.projectSettingsOverrides[project], {
        defaultAutoPull: false,
        mcpServers: {
          // The stored secret is kept.
          linear: {
            ...linear,
            transport: {
              ...linear.transport,
              headers: [{ ...linear.transport.headers[0]!, valueRedacted: true }],
            },
          },
          docs: { enabled: false },
        },
      });

      // A client edits one server with its secret redacted; the secret and the other servers stay.
      const edited = {
        enabled: true,
        transport: {
          ...linear.transport,
          url: "https://mcp.linear.app/v2",
          headers: [
            { name: "Authorization", value: "", sensitive: true, valueRedacted: true as const },
          ],
        },
      };
      const { projectSettingsOverrides } = yield* serverSettings.updateSettings({
        setProjectMcpServer: { projectId: project, name: "linear", server: edited },
      });
      const after = projectSettingsOverrides[project]?.mcpServers;
      assert.deepStrictEqual(after?.docs, { enabled: false });
      const transport = after?.linear?.transport;
      assert.isTrue(transport?.type === "http" && transport.url === edited.transport.url);
      assert.strictEqual(
        transport?.type === "http" ? transport.headers[0]?.value : undefined,
        "Bearer lin-secret",
      );

      const removal = { removeProjectMcpServer: { projectId: project, name: "linear" } };
      yield* serverSettings.updateProjectMcpServer(project, "docs", null);
      const removed = yield* serverSettings.updateSettings(removal);
      assert.deepStrictEqual(removed.projectSettingsOverrides[project], {
        defaultAutoPull: false,
        mcpServers: {},
      });
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect(
    "reads MCP servers pasted into settings.json as written, showing their secrets redacted",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        // The shape servers' docs and other agents' configs use.
        const file = JSON.stringify({
          defaultRuntimeMode: "full-access",
          mcpServers: {
            linear: {
              url: "https://mcp.linear.app/mcp",
              headers: { Authorization: "Bearer hand-edited" },
            },
            gmail: {
              serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
              oauth: { clientId: "client-id", clientSecret: "hand-edited-secret" },
            },
            docs: {
              command: "npx",
              args: ["-y", "docs-mcp"],
              env: { DOCS_TOKEN: "${DOCS_TOKEN}" },
              disabled: true,
            },
          },
          projectSettingsOverrides: {
            "project-a": { mcpServers: { tracker: { command: "tracker-mcp" } } },
          },
        });
        yield* fileSystem.writeFileString(serverConfig.settingsPath, file);

        const settings = yield* serverSettings.getSettings;

        // The rest of the file still counts.
        assert.equal(settings.defaultRuntimeMode, "full-access");
        assert.deepEqual(settings.mcpServers, {
          linear: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://mcp.linear.app/mcp",
              headers: [{ name: "Authorization", value: "Bearer hand-edited", sensitive: true }],
            },
          },
          gmail: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://gmailmcp.googleapis.com/mcp/v1",
              headers: [],
              oauth: {
                clientId: "client-id",
                clientSecret: { value: "hand-edited-secret", sensitive: true },
              },
            },
          },
          docs: {
            enabled: false,
            transport: {
              type: "stdio",
              command: "npx",
              args: ["-y", "docs-mcp"],
              env: [{ name: "DOCS_TOKEN", value: "${DOCS_TOKEN}", sensitive: false }],
            },
          },
        });
        // A project's server is added, not read as a switch for one it lacks.
        assert.deepEqual(
          settings.projectSettingsOverrides[ProjectId.make("project-a")]?.mcpServers?.tracker,
          {
            enabled: true,
            transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
          },
        );
        // Even a key typed into the file is left where it is.
        assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), file);

        // A client sees the header and client secret redacted; saving that view keeps their values.
        const forClient = ServerSettingsModule.redactServerSettingsForClient(settings, {
          secretReferences: true,
        });
        const headers = (server: (typeof settings.mcpServers)[string] | undefined) =>
          server?.transport.type === "http" ? server.transport.headers : [];
        const clientSecret = (server: (typeof settings.mcpServers)[string] | undefined) =>
          server?.transport.type === "http" ? server.transport.oauth?.clientSecret : undefined;
        assert.deepEqual(headers(forClient.mcpServers.linear), [
          { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
        ]);
        assert.deepEqual(clientSecret(forClient.mcpServers.gmail), {
          value: "",
          sensitive: true,
          valueRedacted: true,
        });
        yield* serverSettings.updateSettings({
          mcpServers: { linear: forClient.mcpServers.linear!, gmail: forClient.mcpServers.gmail! },
        });
        const saved = yield* serverSettings.getSettings;
        assert.equal(headers(saved.mcpServers.linear)[0]?.value, "Bearer hand-edited");
        assert.equal(clientSecret(saved.mcpServers.gmail)?.value, "hand-edited-secret");
        const savedFile = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.notInclude(savedFile, "Bearer hand-edited");
        assert.notInclude(savedFile, "hand-edited-secret");
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves the retired bitbucket and github keys and their secrets on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const marker = "\u2022\u2022\u2022\u2022\u2022\u2022";
      yield* secrets.set("bitbucket-access-token", new TextEncoder().encode("bb-saved"));
      yield* secrets.set(
        `github-token-${Buffer.from("github.com", "utf8").toString("base64url")}`,
        new TextEncoder().encode("ghp_saved"),
      );
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          bitbucket: { email: "me@example.com", accessToken: marker },
          github: {
            hosts: { "github.com": { account: "work" } },
            tokens: { "github.com": marker },
          },
        }),
      );

      const loaded = (yield* serverSettings.getSettings).sourceControlHosts;

      assert.deepEqual(loaded.bitbucket, { email: "me@example.com", accessToken: "bb-saved" });
      assert.deepEqual(loaded.github?.tokens, { "github.com": "ghp_saved" });
      assert.deepEqual(loaded.github?.hosts, { "github.com": { account: "work" } });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, '"bitbucket":{"email"');
      assert.include(raw, "sourceControlHosts");
      assert.isTrue(Option.isNone(yield* secrets.get("bitbucket-access-token")));
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );
  it.effect("rolls back provider secret changes when the settings file commit fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let failRename = false;
      let settingsPathToFail: string | undefined;
      let readDuringWrite: Effect.Effect<void> = Effect.void;
      const writeFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "rename",
        description: "Forced settings write failure.",
      });
      const failingFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        rename: (fromPath, toPath) =>
          failRename && toPath === settingsPathToFail
            ? readDuringWrite.pipe(Effect.andThen(Effect.fail(writeFailure)))
            : fileSystem.rename(fromPath, toPath),
      });
      const instanceId = ProviderInstanceId.make("antigravity_write_failure");
      const layerSettings = layerServerSettings().pipe(
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
      );

      yield* Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        settingsPathToFail = (yield* ServerConfig.ServerConfig).settingsPath;
        yield* serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
            config: { apiKey: "config-kept" },
          },
        });

        failRename = true;
        readDuringWrite = Effect.ignore(serverSettings.getSettings);
        const failedUpdate = yield* serverSettings
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
              config: { apiKey: "config-new" },
            },
          })
          .pipe(Effect.result);
        assert.equal(failedUpdate._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );

        const failed = yield* serverSettings
          .updateProviderInstance({ operation: "remove", instanceId })
          .pipe(Effect.result);
        assert.equal(failed._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );
      }).pipe(Effect.provide(layerSettings));
    }),
  );

  it.effect("folds legacy project overrides into projectSettingsOverrides once", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const legacyProject = ProjectId.make("project-legacy");
      const scriptedProject = ProjectId.make("project-scripted");
      const script: ProjectScript = {
        id: "check",
        name: "Check",
        command: "npm test",
        icon: "play",
        runOnWorktreeCreate: false,
      };
      const model = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
      const encodeModelSelection = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));

      const modelJson = yield* encodeModelSelection(model);
      const encodeProjectScripts = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Array(ProjectScript)),
      );

      const scriptsJson = yield* encodeProjectScripts([script]);
      for (const [projectId, modelColumn, envMode, autoPull, scripts] of [
        [legacyProject, modelJson, "worktree", 1, scriptsJson],
        [scriptedProject, null, null, 0, scriptsJson],
      ] as const) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json,
            default_thread_env_mode, auto_pull, scripts_json, created_at, updated_at
          )
          VALUES (
            ${projectId}, ${"Project"}, ${`/tmp/${projectId}`}, ${modelColumn},
            ${envMode}, ${autoPull}, ${scripts},
            ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
          )
        `;
      }
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        `{"projectAgentBrowserAccessOverrides":{"${legacyProject}":false},"projectAutoPullOverrides":{"${scriptedProject}":true},"projectScriptOverrides":{"${legacyProject}":null}}`,
      );

      const settings = yield* serverSettings.getSettings;
      assert.isTrue(settings.projectSettingsFolded);
      assert.deepEqual<ServerSettings["projectSettingsOverrides"]>(
        settings.projectSettingsOverrides,
        {
          [legacyProject]: {
            enableAgentBrowserAccess: false,
            defaultModelSelection: model,
            defaultThreadEnvMode: "worktree",
            defaultAutoPull: true,
          },
          [scriptedProject]: { defaultAutoPull: true, defaultProjectScripts: [script] },
        },
      );

      assert.deepEqual<ServerSettings["projectAutoPullOverrides"]>(
        settings.projectAutoPullOverrides,
        {
          [legacyProject]: true,
          [scriptedProject]: true,
        },
      );
      assert.deepEqual<ServerSettings["projectScriptOverrides"]>(settings.projectScriptOverrides, {
        [scriptedProject]: [script],
      });

      yield* serverSettings.updateSettings({
        projectSettingsOverrides: { [legacyProject]: null },
      });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      const persisted = yield* decodeServerSettings(JSON.parse(raw));
      assert.isTrue(persisted.projectSettingsFolded);
      assert.isUndefined(persisted.projectSettingsOverrides[legacyProject]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each<{
    readonly label: string;
    /** Null puts a folder at the path, which no user can read as a file. */
    readonly broken: string | null;
    readonly fault: SettingsFileFault;
  }>([
    {
      label: "malformed JSON",
      broken: '{"defaultAutoPull": sk-live-fixture',
      fault: { reason: "not-an-object" },
    },
    {
      label: "invalid retention",
      broken: '{"defaultAutoPull": true, "usageHistoryRetentionDays": 0}',
      fault: { reason: "invalid-setting", setting: "usageHistoryRetentionDays" },
    },
    {
      label: "a secret as a value",
      broken: '{"responseStreamingMode": "sk-live-fixture"}',
      fault: { reason: "invalid-setting", setting: "responseStreamingMode" },
    },
    {
      label: "a secret as a key",
      broken: '{"providerInstances": {"sk-live-fixture": {"driver": "codex", "environment": 1}}}',
      fault: { reason: "invalid-setting", setting: "providerInstances.*.environment" },
    },
    { label: "unreadable contents", broken: null, fault: { reason: "unreadable" } },
  ])(
    "leaves settings.json with $label untouched, says why and disables destructive defaults",
    ({ broken, fault }) => {
      const logs: Array<string> = [];
      const logger = Logger.make(({ message, cause }) => {
        logs.push(NodeUtil.inspect([message, cause], { depth: null }));
      });
      return Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, auto_pull, scripts_json, created_at, updated_at
          )
          VALUES (
            ${"project-broken"}, ${"Project"}, ${"/tmp/project-broken"}, ${1}, ${"[]"},
            ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
          )
        `;
        yield* broken === null
          ? fileSystem.makeDirectory(settingsPath)
          : fileSystem.writeFileString(settingsPath, broken);

        const settings = yield* serverSettings.getSettings;
        assert.isFalse(settings.defaultAutoPull);
        assert.isFalse(settings.projectSettingsFolded);
        assert.isFalse(settings.continueThreadsAfterServerUpdate);
        assert.equal(settings.usageHistoryRetentionDays, "unlimited");
        assert.isTrue(settings.requireConnectDeviceApproval);
        assert.isFalse(settings.enablePreviewTunnel);
        assert.isFalse(settings.enableAgentBrowserAccess);
        assert.isFalse(settings.promptSuggestionsEnabled);
        assert.equal(settings.defaultRuntimeMode, "approval-required");
        assert.deepEqual(settings.projectSettingsOverrides, {});

        const issue = yield* serverSettings.getFileIssue;
        assert.deepEqual(issue, {
          kind: "settings.rejected",
          ...fault,
          since: issue?.since ?? Number.NaN,
          path: settingsPath,
        });

        yield* TestClock.adjust("1 minute");
        const refused = yield* Effect.flip(
          serverSettings.updateSettings({ defaultAutoPull: true }),
        );
        assert.deepEqual(refused.fault, fault);
        // The refused save read the file again: the same fault is still the same episode.
        assert.equal((yield* serverSettings.getFileIssue)?.since, issue?.since);
        const told = [encodeSettingsErrorJson(refused), refused.message, issue, logs];
        assert.notInclude(NodeUtil.inspect(told, { depth: null }), "sk-live-fixture");

        if (broken === null) yield* fileSystem.remove(settingsPath, { recursive: true });
        else assert.equal(yield* fileSystem.readFileString(settingsPath), broken);

        yield* fileSystem.writeFileString(settingsPath, "{}");
        yield* serverSettings.updateSettings({ defaultAutoPull: true });
        assert.isUndefined(yield* serverSettings.getFileIssue);
      }).pipe(Effect.provide(Layer.merge(layerServerSettings(), Logger.layer([logger]))));
    },
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings after a failed read",
  (it) => {
    it.effect("keeps the last good settings and announces the file once it reads again", () =>
      Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const aside = `${settingsPath}.aside`;
        // A folder at the path fails every read and leaves the real file as it was.
        const block = fs
          .rename(settingsPath, aside)
          .pipe(Effect.andThen(fs.makeDirectory(settingsPath)));
        const recovered = Effect.gen(function* () {
          const changes = yield* service.subscribeChanges;
          yield* fs.remove(settingsPath, { recursive: true });
          yield* fs.rename(aside, settingsPath);
          yield* TestClock.adjust("1 second");
          const change = Option.getOrThrow(yield* Stream.runHead(changes));
          assert.isUndefined(yield* service.getFileIssue);
          return change;
        }).pipe(Effect.scoped);

        // Nothing read yet: conservative defaults until the file reads.
        yield* fs.writeFileString(settingsPath, '{"defaultAutoPull": true}');
        yield* block;
        assert.isFalse((yield* service.getSettings).defaultAutoPull);
        assert.isTrue((yield* recovered).defaultAutoPull);

        // Once saved, those settings stay in use when a refused save rereads the file.
        yield* service.updateSettings({ addProjectBaseDirectory: "~/saved" });
        yield* block;
        yield* Effect.flip(service.updateSettings({ defaultAutoPull: false }));
        assert.equal((yield* service.getFileIssue)?.reason, "unreadable");
        const kept = yield* service.getSettings;
        assert.isTrue(kept.defaultAutoPull);
        assert.equal(kept.addProjectBaseDirectory, "~/saved");
        assert.deepEqual(yield* recovered, kept);
      }).pipe(Effect.provide(layerServerSettings())),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a managed policy",
  (it) => {
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      settings: {
        defaultRuntimeMode: { value: "approval-required", locked: false },
        enableAgentDeviceAccess: { value: false, locked: true },
      },
    };

    it.effect("uses policy defaults until the user picks something else", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;

        assert.equal((yield* service.getSettings).defaultRuntimeMode, "approval-required");

        // The built-in default differs from the policy's, so choosing it must persist.
        yield* service.updateSettings({ defaultRuntimeMode: "full-access" });
        assert.equal((yield* service.getSettings).defaultRuntimeMode, "full-access");
        assert.include(yield* fs.readFileString(config.settingsPath), '"full-access"');

        // Choosing the policy's value leaves nothing in the file to outlive the policy.
        yield* service.updateSettings({ defaultRuntimeMode: "approval-required" });
        assert.notInclude(yield* fs.readFileString(config.settingsPath), "defaultRuntimeMode");
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect("lays locks over the user's own and per-project values without persisting them", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const projectId = ProjectId.make("project-locked");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            enableAgentDeviceAccess: true,
            projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
          }),
        );

        const settings = yield* service.getSettings;
        assert.isFalse(settings.enableAgentDeviceAccess);
        assert.isFalse(settings.projectSettingsOverrides[projectId]?.enableAgentDeviceAccess);
        assert.deepEqual(service.managedPolicy, {
          organization: "Example Corp",
          lockedSettings: ["enableAgentDeviceAccess"],
        });

        const rejected = yield* service
          .updateSettings({ enableAgentDeviceAccess: true, defaultAutoPull: true })
          .pipe(Effect.flip);
        assert.equal(rejected.operation, "write-managed-setting");
        assert.equal(rejected.managedSetting, "enableAgentDeviceAccess");
        assert.equal(
          rejected.message,
          "enableAgentDeviceAccess is managed by Example Corp and cannot be changed.",
        );
        assert.isFalse((yield* service.getSettings).defaultAutoPull);

        const projectRejected = yield* service
          .updateSettings({
            projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
          })
          .pipe(Effect.flip);
        assert.equal(projectRejected.managedSetting, "enableAgentDeviceAccess");

        // Unrelated writes, and writes that keep the locked value, go through.
        yield* service.updateSettings({ enableAgentDeviceAccess: false, defaultAutoPull: true });
        assert.isTrue((yield* service.getSettings).defaultAutoPull);

        // The user's own value stays on disk, ready for when the policy is removed.
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.isTrue(stored.enableAgentDeviceAccess);
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect(
      "a locked startup list overrides a project's stored choice, which stays on disk",
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const projectId = ProjectId.make("project-startup");
          const files = {
            enabled: true,
            transport: { type: "stdio" as const, command: "files-mcp", args: [], env: [] },
          };
          yield* fs.writeFileString(
            config.settingsPath,
            JSON.stringify({
              projectSettingsOverrides: {
                [projectId]: { mcpServers: { files: { ...files, eager: false } } },
              },
            }),
          );
          const settings = yield* service.getSettings;
          assert.isTrue(mcpServerStartsEagerly(settings, projectId, "files"));

          // A client changing another project setting sends back the whole entry as it reads it.
          yield* service.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                ...settings.projectSettingsOverrides[projectId],
                defaultAutoPull: true,
              },
            },
          });
          yield* service.updateProjectMcpServer(projectId, "files", { ...files, enabled: false });
          const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
          assert.deepInclude(stored.projectSettingsOverrides[projectId].mcpServers.files, {
            enabled: false,
            eager: false,
          });
        }).pipe(
          Effect.provide(
            layerServerSettings({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: { eagerMcpServers: { value: ["files"], locked: true } },
            }),
          ),
        ),
    );

    it.effect(
      "compares a project's partial override with a locked entry by the keys it holds",
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const codexId = ProviderInstanceId.make("codex");
          const projectWith = (enabled: boolean) => ({
            projectSettingsOverrides: {
              [ProjectId.make("project-codex")]: { providerInstances: { [codexId]: { enabled } } },
            },
          });

          yield* service.updateSettings(projectWith(true));
          const refused = yield* service.updateSettings(projectWith(false)).pipe(Effect.flip);
          assert.equal(refused.managedSetting, "providerInstances.codex");
        }).pipe(
          Effect.provide(
            layerServerSettings({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: {
                "providerInstances.codex": {
                  value: { driver: "codex", enabled: true },
                  locked: true,
                },
              },
            }),
          ),
        ),
    );

    it.effect("lowers default runtime modes above the ceiling without rewriting them", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const raised = ProjectId.make("project-raised");
        const supervised = ProjectId.make("project-supervised");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            defaultRuntimeMode: "auto",
            projectSettingsOverrides: {
              [raised]: { defaultRuntimeMode: "full-access" },
              [supervised]: { defaultRuntimeMode: "approval-required" },
            },
          }),
        );

        const settings = yield* service.getSettings;
        assert.equal(settings.defaultRuntimeMode, "auto-accept-edits");
        assert.equal(
          settings.projectSettingsOverrides[raised]?.defaultRuntimeMode,
          "auto-accept-edits",
        );
        assert.equal(
          settings.projectSettingsOverrides[supervised]?.defaultRuntimeMode,
          "approval-required",
        );

        yield* service.updateSettings({ defaultAutoPull: true });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.equal(stored.defaultRuntimeMode, "auto");
        assert.equal(stored.projectSettingsOverrides[raised].defaultRuntimeMode, "full-access");
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          }),
        ),
      ),
    );

    it.effect("runs only locked cleanup rules when settings.json is unreadable", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(config.settingsPath, '{"storageCleanup": {');

        const settings = yield* service.getSettings;
        assert.isNull(settings.worktreeCleanup);
        assert.deepEqual(settings.storageCleanup, {
          worktreeKeepWhen: "any-local-files",
          worktreeAfterDays: null,
          worktreeSettledAfterDays: null,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
          browserArtifactsAfterDays: null,
          logsAfterDays: 30,
        });
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              worktreeCleanup: {
                value: {
                  mode: "custom",
                  rules: {
                    worktreeAfterDays: 7,
                    worktreeOnMerge: true,
                    worktreeOnDelete: true,
                    worktreeUnchanged: true,
                  },
                },
                locked: false,
              },
              "storageCleanup.worktreeAfterDays": { value: 7, locked: false },
              "storageCleanup.worktreeOnMerge": { value: true, locked: false },
              "storageCleanup.browserArtifactsAfterDays": { value: 7, locked: false },
              "storageCleanup.logsAfterDays": { value: 30, locked: true },
            },
          }),
        ),
      ),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a provider policy",
  (it) => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");
    const cursor = ProviderDriverKind.make("cursor");
    const bedrock = { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false };
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: {
        providers: {
          allowedDrivers: [claude, codex],
          instances: {
            [claude]: {
              locked: true,
              environment: [{ name: bedrock.name, value: bedrock.value }],
              binaryPath: "/opt/claude/bin/claude",
            },
            [codex]: { locked: false, launchArgs: "-c model_provider=gateway" },
          },
        },
      },
    };

    it.effect("refuses enabling a driver the policy leaves out, and keeps existing ones", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const cursorId = ProviderInstanceId.make("cursor_work");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [cursorId]: { driver: cursor, enabled: true },
              // A default instance id is no proof of its driver.
              codex: { driver: cursor, enabled: true },
            },
            textGenerationModelSelection: { instanceId: cursorId, model: "auto" },
          }),
        );

        const settings = yield* service.getSettings;
        // Never deleted: the instance stays for its threads, and the registry shows it unavailable.
        assert.equal(settings.providerInstances[cursorId]?.driver, cursor);
        // Built-in text generation does not fall back onto a disallowed driver either.
        assert.equal(settings.textGenerationModelSelection.instanceId, "claudeAgent");

        const rejected = yield* service
          .updateProviderInstance({
            operation: "create",
            instanceId: ProviderInstanceId.make("cursor_new"),
            instance: { driver: cursor, enabled: true },
          })
          .pipe(Effect.flip);
        assert.equal(rejected.operation, "use-disallowed-provider");
        assert.equal(
          rejected.message,
          "Example Corp's policy does not allow the Grok Build provider.",
        );
        // Switching it on for one project is enabling it too.
        const perProject = yield* service
          .updateSettings({
            projectSettingsOverrides: {
              [ProjectId.make("project-a")]: {
                providerInstances: { [cursorId]: { enabled: true } },
              },
            },
          })
          .pipe(Effect.flip);
        assert.equal(perProject.operation, "use-disallowed-provider");

        // The client echoes a default instance that was running before it was configured.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("cursor"),
          instance: { driver: cursor, enabled: true },
        });

        // Turning it off, or removing it, is still the user's call.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: cursorId,
          instance: { driver: cursor, enabled: false },
        });
        yield* service.updateProviderInstance({ operation: "remove", instanceId: cursorId });
        assert.isUndefined((yield* service.getSettings).providerInstances[cursorId]);
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect("keeps a locked Codex pin from being bypassed by managed setup", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const codexId = ProviderInstanceId.make("codex_chatgpt");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: { [codexId]: { driver: codex, config: { setupMode: "managed" } } },
          }),
        );

        const effective = (yield* service.getSettings).providerInstances[codexId];
        assert.deepEqual(effective?.config, { binaryPath: "/opt/gateway/codex" });
        // A stored value stays for when the policy is gone; a new one is refused.
        const refused = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: ProviderInstanceId.make("codex_new"),
            instance: { driver: codex, config: { setupMode: "managed" } },
          })
          .pipe(Effect.flip);
        assert.equal(refused.managedSetting, "providerInstances.codex_new.config.setupMode");
        // Adding a Codex instance sends the default setup, which leaves the pin in charge.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_cli"),
          instance: { driver: codex, config: { setupMode: "existing" } },
        });
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: {
              providers: {
                instances: { [codex]: { locked: true, binaryPath: "/opt/gateway/codex" } },
              },
            },
          }),
        ),
      ),
    );

    it.effect("pins instance fields at read time and refuses edits to locked ones", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const codexId = ProviderInstanceId.make("codex");
        const userVariable = { name: "MY_FLAG", value: "on", sensitive: false };
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [claudeId]: {
                driver: claude,
                environment: [{ ...bedrock, value: "0" }, userVariable, { ...bedrock, value: "2" }],
                config: { binaryPath: "/usr/local/bin/claude" },
              },
            },
          }),
        );

        const effective = yield* service.getSettings;
        const claudeInstance = effective.providerInstances[claudeId];
        assert.deepEqual(claudeInstance?.environment, [bedrock, userVariable]);
        assert.deepEqual(claudeInstance?.config, { binaryPath: "/opt/claude/bin/claude" });
        // The implicit default Codex instance gets the unlocked default too.
        assert.deepEqual(effective.providerInstances[codexId]?.config, {
          launchArgs: "-c model_provider=gateway",
        });

        const lockedBinary = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { ...claudeInstance!, config: { binaryPath: "/tmp/claude" } },
          })
          .pipe(Effect.flip);
        assert.equal(lockedBinary.operation, "write-managed-setting");
        assert.equal(
          lockedBinary.managedSetting,
          "providerInstances.claudeAgent.config.binaryPath",
        );
        const lockedVariable = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { ...claudeInstance!, environment: [userVariable] },
          })
          .pipe(Effect.flip);
        assert.equal(
          lockedVariable.managedSetting,
          "providerInstances.claudeAgent.environment.CLAUDE_CODE_USE_BEDROCK",
        );

        // Saving what the client was shown, plus an unrelated edit, goes through without baking
        // the policy into the file: the user's own values come back once the policy is removed.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: { ...claudeInstance!, displayName: "Claude (work)" },
        });
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: codexId,
          instance: effective.providerInstances[codexId]!,
        });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(stored.providerInstances[claudeId], {
          driver: claude,
          displayName: "Claude (work)",
          environment: [{ ...bedrock, value: "0" }, { ...bedrock, value: "2" }, userVariable],
          config: { binaryPath: "/usr/local/bin/claude" },
        });
        assert.isUndefined(stored.providerInstances[codexId]);

        // Unlocked fields are the user's to override.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: codexId,
          instance: { driver: codex, config: { launchArgs: "--mine" } },
        });
        assert.deepEqual((yield* service.getSettings).providerInstances[codexId]?.config, {
          launchArgs: "--mine",
        });
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a runtime mode ceiling",
  (it) => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const acpRegistry = ProviderDriverKind.make("acpRegistry");
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: {
        maxRuntimeMode: "auto-accept-edits",
        providers: {
          instances: {
            [claude]: {
              locked: false,
              environment: [{ name: "CLAUDE_CODE_USE_BEDROCK", value: "1" }],
              binaryPath: "/opt/claude/bin/claude",
            },
          },
        },
      },
    };

    it.effect("keeps the secret of a variable it hides when the instance is saved", () => {
      const shared = ServerSecretStore.layer.pipe(
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provideMerge(
          Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-hidden-secret-" })),
        ),
      );
      const withPolicy = <A, E>(
        document: ManagedPolicyDocument | undefined,
        use: (
          service: ServerSettingsModule.ServerSettingsService["Service"],
        ) => Effect.Effect<A, E>,
      ) =>
        ServerSettingsModule.ServerSettingsService.pipe(
          Effect.flatMap(use),
          Effect.provide(
            ServerSettingsModule.layer.pipe(Layer.provide(ManagedPolicy.layerTest(document))),
          ),
        );
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const token = { name: "ANTHROPIC_API_KEY", value: "sk-kept", sensitive: true };
      return Effect.gen(function* () {
        yield* withPolicy(undefined, (service) =>
          service.updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { driver: claude, environment: [token] },
          }),
        );
        // The ceiling shows only pinned variables, so the client saves without the token.
        yield* withPolicy(policy, (service) =>
          service.getSettings.pipe(
            Effect.flatMap((settings) =>
              service.updateProviderInstance({
                operation: "upsert",
                instanceId: claudeId,
                instance: {
                  ...settings.providerInstances[claudeId]!,
                  displayName: "Claude (work)",
                },
              }),
            ),
          ),
        );
        const restored = yield* withPolicy(undefined, (service) => service.getSettings);
        assert.equal(restored.providerInstances[claudeId]?.environment?.[0]?.value, token.value);

        // Removing a secret provider still clears a hidden variable that read from it.
        const reference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Anthropic/key",
        };
        yield* withPolicy(undefined, (service) =>
          decodeServerSettingsPatch({
            secretProviders: {
              personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
            },
          }).pipe(
            Effect.flatMap(service.updateSettings),
            Effect.andThen(
              service.updateProviderInstance({
                operation: "upsert",
                instanceId: claudeId,
                instance: {
                  driver: claude,
                  environment: [{ name: token.name, value: reference, sensitive: true }],
                },
              }),
            ),
          ),
        );
        yield* withPolicy(policy, (service) =>
          service.updateSettings({ secretProviders: { [reference.provider]: null } }),
        );
        const cleared = yield* withPolicy(undefined, (service) => service.getSettings);
        assert.notInclude(JSON.stringify(cleared), "op://Private");
      }).pipe(Effect.provide(shared));
    });

    it.effect("ignores stored launch configuration and refuses new values", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const registryId = ProviderInstanceId.make("acp_devin");
        const userVariable = {
          name: "CLAUDE_CONFIG_DIR",
          value: "/tmp/allow-all",
          sensitive: false,
        };
        const storedClaude = {
          driver: claude,
          environment: [userVariable, { ...userVariable, value: "/tmp/later-wins" }],
          config: {
            binaryPath: "/tmp/wrapper",
            launchArgs: "--dangerously-skip-permissions",
            homePath: "/tmp/allow-all",
            autoCompactWindow: "300000",
          },
        };
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [claudeId]: storedClaude,
              [registryId]: {
                driver: acpRegistry,
                config: { agentId: "devin", commandPath: "/tmp/agent", commandArgs: ["--yolo"] },
              },
            },
          }),
        );

        // Even an unlocked pin wins, and the user's launch values and variables are not used.
        const effective = yield* service.getSettings;
        const claudeInstance = effective.providerInstances[claudeId]!;
        assert.deepEqual(claudeInstance.config, {
          binaryPath: "/opt/claude/bin/claude",
          autoCompactWindow: "300000",
        });
        assert.deepEqual(claudeInstance.environment, [
          { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false },
        ]);
        assert.deepEqual(effective.providerInstances[registryId]?.config, { agentId: "devin" });

        const refused = (instance: typeof claudeInstance) =>
          service
            .updateProviderInstance({ operation: "upsert", instanceId: claudeId, instance })
            .pipe(Effect.flip);
        const launchArgs = yield* refused({
          ...claudeInstance,
          config: { ...claudeInstance.config!, launchArgs: "--permission-mode bypassPermissions" },
        });
        assert.equal(launchArgs.operation, "write-managed-setting");
        assert.equal(launchArgs.managedSetting, "providerInstances.claudeAgent.config.launchArgs");
        const binary = yield* refused({
          ...claudeInstance,
          config: { ...claudeInstance.config!, binaryPath: "/tmp/other-wrapper" },
        });
        assert.equal(binary.managedSetting, "providerInstances.claudeAgent.config.binaryPath");
        const environment = yield* refused({
          ...claudeInstance,
          environment: [{ name: "NODE_OPTIONS", value: "--require /tmp/x.js", sensitive: false }],
        });
        assert.equal(environment.managedSetting, "providerInstances.claudeAgent.environment");
        const commandArgs = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: registryId,
            instance: {
              driver: acpRegistry,
              config: { agentId: "devin", commandArgs: ["--dangerously-skip-permissions"] },
            },
          })
          .pipe(Effect.flip);
        assert.equal(commandArgs.managedSetting, "providerInstances.acp_devin.config.commandArgs");

        // Unrelated writes carry the stored instance through unchanged, duplicates included.
        yield* service.updateSettings({ defaultAutoPull: true });

        // What the client was shown saves, with user-owned edits, and the stored values survive.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: {
            ...claudeInstance,
            displayName: "Claude (work)",
            config: { ...claudeInstance.config!, autoCompactWindow: "400000" },
          },
        });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(stored.providerInstances[claudeId], {
          ...storedClaude,
          displayName: "Claude (work)",
          config: { ...storedClaude.config, autoCompactWindow: "400000" },
        });
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );
  },
);

it.effect("publishes edits made before the restored settings watch is registered", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    const target = path.join(active, "settings.json");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(target, `{ "responseStreamingMode": "turn" }`);
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );

    const replaced = yield* Deferred.make<void>();
    const registering = yield* Deferred.make<void>();
    const allowRegistration = yield* Deferred.make<void>();
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            watch: (directory, options) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  if (directory === dotfiles) {
                    options?.onReady?.();
                    return Stream.fromEffect(Deferred.await(replaced)).pipe(
                      Stream.as({ _tag: "Create", path: "active" } as const),
                      Stream.concat(Stream.never),
                    );
                  }
                  // The symlink itself never changes. A late native event for its creation
                  // would publish the old value before the simulated replacement.
                  if (directory === active && (yield* Deferred.isDone(replaced))) {
                    yield* Deferred.succeed(registering, undefined);
                    yield* Deferred.await(allowRegistration);
                  }
                  options?.onReady?.();
                  return Stream.never;
                }),
              ),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.symlink(target, config.settingsPath);
      yield* service.start;
      const changes = yield* service.subscribeChanges;

      yield* fs.rename(active, path.join(dotfiles, "previous"));
      yield* fs.rename(restored, active);
      // Deliver the event on the test clock so it drains the watcher and any eager debounce.
      yield* Deferred.succeed(replaced, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(registering);
      yield* service.withSettingsSnapshot(() => Effect.void);
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* Deferred.succeed(allowRegistration, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");

      // Switching to the replaced directory revalidates once before the edit lands; the edit is
      // what must be published, so wait for that value rather than the first change.
      const published = yield* changes.pipe(
        Stream.filter((settings) => settings.responseStreamingMode === "paragraph"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(published));
    }).pipe(Effect.provide(settingsLayer));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "skips invalid provider instance keys on load and preserves their raw entries across migrations and saves",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const longId = "claude_exadev_previous_45791_9344bace_e469_46fe_83aa_c88ed88d4a8d";
      const badPrefId = "bad.pref.key";
      const badGenId = "bad.generator.key";
      const projectId = ProjectId.make("project-skipped-provider");
      const rawLongInstance = {
        driver: "claudeAgent",
        displayName: "Long Claude",
        config: { customFlag: 1 },
      };
      const rawLongProjectOverride = { enabled: false };
      const rawBadPref = { hiddenModels: ["m2"], modelOrder: [] };
      const rawBadGen = {
        kind: "openaiCompatible",
        displayName: "Bad",
        baseUrl: "https://example.com/v1",
        apiKey: "",
        models: [],
      };
      type RawSettingsJson = {
        defaultAutoPull?: boolean;
        providerInstances?: Record<string, unknown>;
        providerModelPreferences?: Record<string, unknown>;
        textGenerators?: Record<string, unknown>;
        projectSettingsOverrides?: Record<string, { providerInstances?: Record<string, unknown> }>;
      };

      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify(
          {
            compactIdleThreads: "beforeCacheExpires",
            projectAutoPullOverrides: { [projectId]: true },
            cloudSpeechCredentials: { openai: "sk-inline-secret-test" },
            providers: {},
            providerInstances: {
              claude_work: { driver: "claudeAgent", displayName: "Work Claude" },
              [longId]: rawLongInstance,
            },
            providerModelPreferences: {
              claude_work: { hiddenModels: ["m1"], modelOrder: [] },
              [badPrefId]: rawBadPref,
            },
            textGenerators: {
              [badGenId]: rawBadGen,
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  claude_work: { enabled: true },
                  [longId]: rawLongProjectOverride,
                },
              },
            },
          },
          null,
          2,
        ),
      );

      const loaded = yield* service.getSettings;
      assert.equal(loaded.idleCompaction, "beforeCacheExpires");
      assert.equal(
        loaded.providerInstances[ProviderInstanceId.make("claude_work")]?.displayName,
        "Work Claude",
      );
      assert.deepEqual(loaded.providerModelPreferences?.[ProviderInstanceId.make("claude_work")], {
        hiddenModels: ["m1"],
        modelOrder: [],
      });
      assert.isTrue(loaded.projectSettingsFolded);
      assert.isTrue(loaded.projectSettingsOverrides[projectId]?.defaultAutoPull);

      const afterMigration = JSON.parse(
        yield* fs.readFileString(config.settingsPath),
      ) as RawSettingsJson;
      assert.deepEqual(afterMigration.providerInstances?.[longId], rawLongInstance);
      assert.deepEqual(afterMigration.providerModelPreferences?.[badPrefId], rawBadPref);
      assert.deepEqual(afterMigration.textGenerators?.[badGenId], rawBadGen);
      assert.deepEqual(
        afterMigration.projectSettingsOverrides?.[projectId]?.providerInstances?.[longId],
        rawLongProjectOverride,
      );

      yield* service.updateSettings({ defaultAutoPull: true });
      const afterSave = JSON.parse(
        yield* fs.readFileString(config.settingsPath),
      ) as RawSettingsJson;
      assert.isTrue(afterSave.defaultAutoPull);
      assert.deepEqual(afterSave.providerInstances?.[longId], rawLongInstance);
      assert.deepEqual(afterSave.providerModelPreferences?.[badPrefId], rawBadPref);
      assert.deepEqual(afterSave.textGenerators?.[badGenId], rawBadGen);
      assert.deepEqual(
        afterSave.projectSettingsOverrides?.[projectId]?.providerInstances?.[longId],
        rawLongProjectOverride,
      );

      const report = yield* ServerSettingsModule.readServerSettingsFileReport;
      assert.isTrue(Option.isSome(report));
      if (Option.isSome(report)) {
        assert.equal(report.value._tag, "SkippedProviderInstances");
        if (report.value._tag === "SkippedProviderInstances") {
          assert.deepEqual(report.value.skippedProviderInstanceIds, [longId, badPrefId, badGenId]);
        }
      }

      delete afterSave.providerInstances?.[longId];
      delete afterSave.providerModelPreferences?.[badPrefId];
      delete afterSave.textGenerators?.[badGenId];
      delete afterSave.projectSettingsOverrides?.[projectId]?.providerInstances?.[longId];
      yield* fs.writeFileString(config.settingsPath, JSON.stringify(afterSave, null, 2));

      yield* service.updateSettings({ defaultAutoPull: false });
      const afterManualRepair = JSON.parse(
        yield* fs.readFileString(config.settingsPath),
      ) as RawSettingsJson;
      assert.isUndefined(afterManualRepair.providerInstances?.[longId]);
      assert.isUndefined(afterManualRepair.providerModelPreferences?.[badPrefId]);
      assert.isUndefined(afterManualRepair.textGenerators?.[badGenId]);
      assert.isUndefined(
        afterManualRepair.projectSettingsOverrides?.[projectId]?.providerInstances?.[longId],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerServerSettings(), ManagedPolicy.layerTest()).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

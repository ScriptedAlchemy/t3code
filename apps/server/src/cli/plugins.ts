import { LocalProviderInstallPointer } from "@t3tools/contracts";
import type { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Argument, Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as FeaturePluginInstaller from "../plugins/FeaturePluginInstaller.ts";
import * as ProviderPluginInstaller from "../plugins/ProviderPluginInstaller.ts";
import { baseDirFlag } from "./serverFlags.ts";

const description = "Install and manage locally trusted plugins.";
const lockSha256Flag = Flag.String("lock-sha256").pipe(
  Flag.withSchema(LocalProviderInstallPointer.fields.lockSha256),
  Flag.withDescription("Expected SHA-256 of lock.json for a local store."),
);

type Installer = ProviderPluginInstaller.ProviderPluginInstaller["Service"];
type Status = Effect.Success<ReturnType<Installer["install"]>>;
type FeatureInstaller = FeaturePluginInstaller.FeaturePluginInstaller["Service"];
type FeatureStatus = Effect.Success<ReturnType<FeatureInstaller["install"]>>;

function formatStatus(status: Status | undefined) {
  if (!status) return "No installed provider selection.";
  return [
    ...(status.lockSha256 === undefined ? [] : [`Provider lock ${status.lockSha256}`]),
    ...status.plugins.map(({ enabled, release }) => {
      const unavailable = status.unavailable.find(({ pluginId }) => pluginId === release.pluginId);
      const state = unavailable
        ? `unavailable (${unavailable.reason})`
        : enabled
          ? "enabled"
          : "disabled";
      const label = release.title ? `${release.title} (${release.pluginId})` : release.pluginId;
      return `${label} ${release.releaseId} ${state}`;
    }),
    ...status.remotes.map(
      ({ source, pluginId }) => `Remote provider ${pluginId} from ${new URL(source).origin}`,
    ),
  ].join("\n");
}

const resolveStateDir = Effect.fn("plugins.resolveStateDir")(function* (
  configuredBaseDir: Option.Option<string>,
) {
  const envHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  const baseDir = yield* resolveBaseDir(
    Option.getOrUndefined(Option.orElse(configuredBaseDir, () => envHome)),
  );
  const { stateDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  return stateDir;
});

const run = Effect.fn("plugins.run")(function* (
  configuredBaseDir: Option.Option<string>,
  use: (installer: Installer) => Effect.Effect<Status | undefined, ProviderInstallationError>,
) {
  const stateDir = yield* resolveStateDir(configuredBaseDir);
  const result = yield* Effect.flatMap(ProviderPluginInstaller.ProviderPluginInstaller, use).pipe(
    Effect.provide(ProviderPluginInstaller.layer(stateDir)),
    Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })),
  );
  yield* Console.log(formatStatus(result));
});

const add = Command.make("add", {
  url: Argument.String("url").pipe(
    Argument.withDescription("Provider release descriptor URL from a trusted publisher."),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Add or update a live provider from a release URL. Keep other providers. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ url, baseDir }) => run(baseDir, (installer) => installer.add(url))),
);

const install = Command.make("install", {
  source: Argument.String("path-or-url").pipe(
    Argument.withDescription("Local store path or provider release descriptor URL."),
  ),
  lockSha256: lockSha256Flag.pipe(Flag.optional),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Replace the provider selection with a local store or a live provider release URL. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ source, lockSha256, baseDir }) =>
    run(baseDir, (installer) => installer.install(source, Option.getOrUndefined(lockSha256))),
  ),
);

const status = Command.make("status", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Show the installed provider selection."),
  Command.withHandler(({ baseDir }) => run(baseDir, (installer) => installer.status())),
);

const enable = Command.make("enable", {
  pluginId: Argument.String("plugin-id").pipe(
    Argument.withDescription("Installed provider plugin ID."),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Enable one installed provider plugin. Restart T3 Code to apply."),
  Command.withHandler(({ pluginId, baseDir }) =>
    run(baseDir, (installer) => installer.enable(pluginId)),
  ),
);

const disable = Command.make("disable", {
  pluginId: Argument.String("plugin-id").pipe(
    Argument.withDescription("Provider plugin ID. Omit to disable all installed providers."),
    Argument.optional,
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Disable provider plugins and retain their accounts. Restart T3 Code to apply.",
  ),
  Command.withHandler(({ pluginId, baseDir }) =>
    run(baseDir, (installer) => installer.disable(Option.getOrUndefined(pluginId))),
  ),
);

const rollback = Command.make("rollback", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Restore the previous provider selection."),
  Command.withHandler(({ baseDir }) => run(baseDir, (installer) => installer.rollback())),
);

function formatFeatureStatus(status: FeatureStatus | undefined) {
  if (!status) return "No installed feature selection.";
  const singlePlugin = status.plugins.length === 1 ? status.plugins[0] : undefined;
  return [
    ...(singlePlugin ? [`Feature lock ${singlePlugin.lockSha256}`] : []),
    ...(status.selectedEditor ? [`Composer editor ${status.selectedEditor}`] : []),
    status.canRollback ? "Previous feature selection saved." : "No previous feature selection.",
    ...status.plugins.map(({ enabled, release, lockSha256 }) => {
      const unavailable = status.unavailable.find(({ pluginId }) => pluginId === release.pluginId);
      const state = unavailable
        ? `unavailable (${unavailable.reason})`
        : enabled
          ? "enabled"
          : "disabled";
      const summary = `${release.pluginId} ${release.releaseId} ${state}`;
      return singlePlugin ? summary : `${summary} (lock ${lockSha256})`;
    }),
  ].join("\n");
}

const runFeature = Effect.fn("plugins.feature.run")(function* (
  configuredBaseDir: Option.Option<string>,
  use: (
    installer: FeatureInstaller,
  ) => Effect.Effect<FeatureStatus | string | undefined, ProviderInstallationError>,
) {
  const stateDir = yield* resolveStateDir(configuredBaseDir);
  const result = yield* Effect.flatMap(FeaturePluginInstaller.FeaturePluginInstaller, use).pipe(
    Effect.provide(FeaturePluginInstaller.layer(stateDir)),
    Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })),
  );
  yield* Console.log(typeof result === "string" ? result : formatFeatureStatus(result));
});

const companionFlags = {
  source: Argument.String("path-or-url").pipe(
    Argument.withDescription("Trusted companion directory or HTTPS URL."),
  ),
  manifestSha256: Flag.String("manifest-sha256").pipe(
    Flag.withSchema(LocalProviderInstallPointer.fields.lockSha256),
    Flag.withDescription("Expected SHA-256 of federation-artifacts.json."),
  ),
  baseDir: baseDirFlag,
};

const featureStage = Command.make("stage", companionFlags).pipe(
  Command.withDescription(
    "Verify and stage a trusted companion for this host without changing activation.",
  ),
  Command.withHandler(({ source, manifestSha256, baseDir }) =>
    runFeature(baseDir, (installer) => installer.stage(source, manifestSha256)),
  ),
);

const featureEnable = Command.make("enable", companionFlags).pipe(
  Command.withDescription(
    "Add or update a trusted companion for this host. Keep other features. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ source, manifestSha256, baseDir }) =>
    runFeature(baseDir, (installer) => installer.enable(source, manifestSha256)),
  ),
);

const featureDistributionOptions = {
  directory: Argument.String("directory").pipe(
    Argument.withDescription("Local feature distribution from a trusted publisher."),
  ),
  lockSha256: lockSha256Flag,
  baseDir: baseDirFlag,
};

const featureAdd = Command.make("add", featureDistributionOptions).pipe(
  Command.withDescription(
    "Add or update a feature plugin from a trusted local distribution. Keep other features. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ directory, lockSha256, baseDir }) =>
    runFeature(baseDir, (installer) => installer.add(directory, lockSha256)),
  ),
);

const featureInstall = Command.make("install", featureDistributionOptions).pipe(
  Command.withDescription(
    "Replace the feature selection with a trusted local distribution. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ directory, lockSha256, baseDir }) =>
    runFeature(baseDir, (installer) => installer.install(directory, lockSha256)),
  ),
);

const featureStatus = Command.make("status", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Show the installed feature selection."),
  Command.withHandler(({ baseDir }) => runFeature(baseDir, (installer) => installer.status())),
);

const featureDisable = Command.make("disable", {
  pluginId: Argument.String("plugin-id").pipe(
    Argument.withDescription("Feature plugin ID. Omit to disable all installed features."),
    Argument.optional,
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Disable feature plugins and retain their files. Restart T3 Code to apply.",
  ),
  Command.withHandler(({ pluginId, baseDir }) =>
    runFeature(baseDir, (installer) => installer.disable(Option.getOrUndefined(pluginId))),
  ),
);

const featureEditor = Command.make("editor", {
  id: Argument.String("contribution-id").pipe(
    Argument.withDescription("Installed editor ID (plugin-id/local-id) or default."),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Select an installed composer editor or restore the default. Restart T3 Code to apply.",
  ),
  Command.withHandler(({ id, baseDir }) =>
    runFeature(baseDir, (installer) => installer.selectEditor(id === "default" ? undefined : id)),
  ),
);

const featureRollback = Command.make("rollback", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Restore the previous feature selection. Restart T3 Code to apply."),
  Command.withHandler(({ baseDir }) => runFeature(baseDir, (installer) => installer.rollback())),
);

const feature = Command.make("feature").pipe(
  Command.withDescription("Install and manage locally trusted feature plugins."),
  Command.withSubcommands([
    featureStage,
    featureEnable,
    featureAdd,
    featureInstall,
    featureStatus,
    featureDisable,
    featureEditor,
    featureRollback,
  ]),
);

export const pluginsCommand = Command.make("plugins").pipe(
  Command.withDescription(description),
  Command.withSubcommands([add, install, status, enable, disable, rollback, feature]),
);

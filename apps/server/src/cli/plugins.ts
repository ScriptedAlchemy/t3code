import { LocalProviderInstallPointer } from "@t3tools/contracts/desktopBootstrap";
import type { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Option from "effect/Option";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as CliError from "effect/cli/CliError";

import {
  bundledCompanionSource,
  listBundledCompanions,
} from "../plugins/bundledFeatureCompanions.ts";
import * as FeaturePluginInstaller from "../plugins/FeaturePluginInstaller.ts";
import { packPluginBuild } from "../plugins/packPlugin.ts";
import { ProviderAccountMode } from "../plugins/providerAccounts.ts";
import * as ProviderPluginInstaller from "../plugins/ProviderPluginInstaller.ts";
import * as VaultPluginInstaller from "../plugins/VaultPluginInstaller.ts";
import { pluginCatalogCommands, resolveStateDir, withCatalog } from "./pluginCatalog.ts";
import { allowAccountsFlag, baseDirFlag } from "./serverFlags.ts";

const description = "Package, install and manage locally trusted plugins.";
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

const run = Effect.fn("plugins.run")(function* (
  configuredBaseDir: Option.Option<string>,
  allowAccounts: boolean,
  use: (installer: Installer) => Effect.Effect<Status | undefined, ProviderInstallationError>,
  access: "change" | "read" = "change",
) {
  const result = yield* withCatalog(configuredBaseDir, ({ exclusive }) =>
    Effect.flatMap(ProviderPluginInstaller.ProviderPluginInstaller, use).pipe(
      Effect.provideService(ProviderAccountMode, allowAccounts ? "allow" : "refuse"),
      access === "change" ? exclusive : Function.identity,
    ),
  );
  yield* Console.log(formatStatus(result));
});

const add = Command.make("add", {
  url: Argument.String("url").pipe(
    Argument.withDescription("Provider release descriptor URL from a trusted publisher."),
  ),
  allowAccounts: allowAccountsFlag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Add or update a live provider from a release URL. Keep other providers. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ url, allowAccounts, baseDir }) =>
    run(baseDir, allowAccounts, (installer) => installer.add(url)),
  ),
);

const install = Command.make("install", {
  source: Argument.String("path-or-url").pipe(
    Argument.withDescription("Local store path or provider release descriptor URL."),
  ),
  lockSha256: lockSha256Flag.pipe(Flag.optional),
  keepRemotes: Flag.Boolean("keep-remotes").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Keep registered remote providers when replacing the local distribution."),
  ),
  allowAccounts: allowAccountsFlag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Replace the provider selection with a local store or a live provider release URL. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ source, lockSha256, keepRemotes, allowAccounts, baseDir }) =>
    run(baseDir, allowAccounts, (installer) =>
      installer.install(source, Option.getOrUndefined(lockSha256), { keepRemotes }),
    ),
  ),
);

const status = Command.make("status", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Show the installed provider selection."),
  Command.withHandler(({ baseDir }) =>
    run(baseDir, false, (installer) => installer.status(), "read"),
  ),
);

const enable = Command.make("enable", {
  pluginId: Argument.String("plugin-id").pipe(
    Argument.withDescription("Installed provider plugin ID."),
  ),
  allowAccounts: allowAccountsFlag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Enable one installed provider plugin. Restart T3 Code to apply."),
  Command.withHandler(({ pluginId, allowAccounts, baseDir }) =>
    run(baseDir, allowAccounts, (installer) => installer.enable(pluginId)),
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
    run(baseDir, false, (installer) => installer.disable(Option.getOrUndefined(pluginId))),
  ),
);

const rollback = Command.make("rollback", {
  allowAccounts: allowAccountsFlag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Restore the previous provider selection."),
  Command.withHandler(({ allowAccounts, baseDir }) =>
    run(baseDir, allowAccounts, (installer) => installer.rollback()),
  ),
);

function formatCompanion(companion: FeatureStatus["companions"][number] | undefined) {
  if (!companion) return "";
  switch (companion.state) {
    case "ready":
      return `, companion ${companion.manifestSha256} verified`;
    case "override":
      return ", companion set by this shell's environment and not checked";
    default:
      return `, companion unavailable (${FeaturePluginInstaller.companionProblem(companion)})`;
  }
}

function formatFeatureStatus(status: FeatureStatus | undefined) {
  if (!status) return "No installed feature selection.";
  const singlePlugin = status.plugins.length === 1 ? status.plugins[0] : undefined;
  return [
    ...(singlePlugin ? [`Feature lock ${singlePlugin.lockSha256}`] : []),
    ...(status.selectedEditor ? [`Composer editor ${status.selectedEditor}`] : []),
    ...(status.selectedReplacement ? [`Composer footer ${status.selectedReplacement}`] : []),
    status.canRollback ? "Previous feature selection saved." : "No previous feature selection.",
    ...status.plugins.map(({ enabled, release, lockSha256 }) => {
      const unavailable = status.unavailable.find(({ pluginId }) => pluginId === release.pluginId);
      const companion = status.companions.find(({ pluginId }) => pluginId === release.pluginId);
      const state = unavailable
        ? `unavailable (${unavailable.reason})`
        : enabled
          ? `enabled${formatCompanion(companion)}`
          : "disabled";
      const summary = `${release.pluginId} ${release.releaseId} ${state}`;
      return singlePlugin ? summary : `${summary} (lock ${lockSha256})`;
    }),
  ].join("\n");
}

const runFeature = Effect.fn("plugins.feature.run")(function* <R>(
  configuredBaseDir: Option.Option<string>,
  use: (
    installer: FeatureInstaller,
  ) => Effect.Effect<FeatureStatus | string | undefined, ProviderInstallationError, R>,
  access: "change" | "read" = "change",
) {
  const {
    value,
    notice,
  }: { readonly value: FeatureStatus | string | undefined; readonly notice?: string } =
    yield* withCatalog(configuredBaseDir, ({ exclusiveWithNotice }) => {
      const used = Effect.flatMap(FeaturePluginInstaller.FeaturePluginInstaller, use);
      return access === "change"
        ? exclusiveWithNotice(used)
        : Effect.map(used, (value) => ({ value }));
    });
  yield* Console.log(typeof value === "string" ? value : formatFeatureStatus(value));
  if (notice) yield* Console.log(notice);
});

const manifestSha256Flag = Flag.String("manifest-sha256").pipe(
  Flag.withSchema(LocalProviderInstallPointer.fields.lockSha256),
  Flag.withDescription("Expected SHA-256 of federation-artifacts.json."),
);

const companionFlags = {
  source: Argument.String("path-or-url").pipe(
    Argument.withDescription(
      "Trusted companion directory, or the HTTPS URL of a directory or npm package (.tgz).",
    ),
    Argument.optional,
  ),
  bundled: Flag.Boolean("bundled").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Use the companion packaged with this t3 executable under the pin."),
  ),
  manifestSha256: manifestSha256Flag,
  baseDir: baseDirFlag,
};

const withCompanion = (
  input: {
    readonly source: Option.Option<string>;
    readonly bundled: boolean;
    readonly manifestSha256: string;
    readonly baseDir: Option.Option<string>;
  },
  use: (
    installer: FeatureInstaller,
    source: string,
  ) => Effect.Effect<FeatureStatus | string, ProviderInstallationError>,
) =>
  input.bundled === Option.isSome(input.source)
    ? Effect.fail(
        new CliError.UserError({
          cause: undefined,
          userMessage: "Pass a companion directory or HTTPS URL, or --bundled.",
        }),
      )
    : runFeature(input.baseDir, (installer) =>
        Option.match(input.source, {
          onSome: Effect.succeed,
          onNone: () => bundledCompanionSource(input.manifestSha256),
        }).pipe(Effect.flatMap((source) => use(installer, source))),
      );

const featureStage = Command.make("stage", companionFlags).pipe(
  Command.withDescription(
    "Verify and stage a trusted companion for this host without changing activation.",
  ),
  Command.withHandler((input) =>
    withCompanion(input, (installer, source) => installer.stage(source, input.manifestSha256)),
  ),
);

const featureEnable = Command.make("enable", companionFlags).pipe(
  Command.withDescription(
    "Add or update a trusted companion for this host. Keep other features. Restart T3 Code to load it.",
  ),
  Command.withHandler((input) =>
    withCompanion(input, (installer, source) => installer.enable(source, input.manifestSha256)),
  ),
);

const featureCompanion = Command.make("companion", {
  pluginId: Argument.String("plugin-id").pipe(
    Argument.withDescription("Installed feature plugin ID that uses a companion."),
  ),
  ...companionFlags,
}).pipe(
  Command.withDescription(
    "Verify and keep a trusted companion for one installed feature without enabling the companion itself. To load it, restart T3 Code, or choose Try again under Settings → Plugins if the feature did not start.",
  ),
  Command.withHandler((input) =>
    withCompanion(input, (installer, source) =>
      installer.useCompanion(input.pluginId, source, input.manifestSha256),
    ),
  ),
);

const featureForgetCompanion = Command.make("forget-companion", {
  pluginId: Argument.String("plugin-id").pipe(
    Argument.withDescription("Feature plugin ID with a saved companion."),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Stop using the saved companion for one feature. Restart T3 Code to apply.",
  ),
  Command.withHandler(({ pluginId, baseDir }) =>
    runFeature(baseDir, (installer) => installer.forgetCompanion(pluginId)),
  ),
);

const featureBundled = Command.make("bundled", {}).pipe(
  Command.withDescription(
    "List companions packaged with this t3 executable. Compare each digest with the publisher before enabling.",
  ),
  Command.withHandler(() =>
    Effect.gen(function* () {
      const companions = yield* listBundledCompanions().pipe(
        Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })),
      );
      if (companions.length === 0) {
        return yield* Console.log("No companions are packaged with this t3 executable.");
      }
      yield* Console.log(
        companions
          .map((companion) =>
            "unavailable" in companion
              ? `${companion.manifestSha256} unavailable (${companion.unavailable})`
              : `${companion.manifestSha256} ${companion.pluginId} ${companion.releaseId}`,
          )
          .join("\n"),
      );
    }),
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
  Command.withHandler(({ baseDir }) =>
    runFeature(baseDir, (installer) => installer.status(), "read"),
  ),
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

const featureUninstall = Command.make("uninstall", {
  pluginId: Argument.String("plugin-id").pipe(Argument.withDescription("Feature plugin ID.")),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Remove a feature plugin, its files and its permissions. Rollback cannot restore it. Its saved data stays. Restart T3 Code to apply.",
  ),
  Command.withHandler(({ pluginId, baseDir }) =>
    runFeature(baseDir, (installer) => installer.uninstall(pluginId)),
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

const featureFooter = Command.make("footer", {
  id: Argument.String("contribution-id").pipe(
    Argument.withDescription("Installed footer ID (plugin-id/local-id) or default."),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Select an installed composer footer or restore the default. Restart T3 Code to apply.",
  ),
  Command.withHandler(({ id, baseDir }) =>
    runFeature(baseDir, (installer) => installer.selectFooter(id === "default" ? undefined : id)),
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
    featureCompanion,
    featureForgetCompanion,
    featureBundled,
    featureAdd,
    featureInstall,
    featureStatus,
    featureDisable,
    featureUninstall,
    featureEditor,
    featureFooter,
    featureRollback,
  ]),
);

type VaultInstaller = VaultPluginInstaller.VaultPluginInstaller["Service"];
type VaultStatus = Effect.Success<ReturnType<VaultInstaller["install"]>>;

function formatVaultStatus(status: VaultStatus | undefined) {
  if (!status) return "No installed vaults.";
  return [
    `Vault lock ${status.lockSha256}`,
    status.canRollback ? "Previous vault selection saved." : "No previous vault selection.",
    ...status.plugins.map(({ enabled, release }) => {
      const unavailable = status.unavailable.find(({ pluginId }) => pluginId === release.pluginId);
      const state = unavailable
        ? `unavailable (${unavailable.reason})`
        : enabled
          ? "enabled"
          : "disabled";
      const vaults = release.providers.map(({ label, kind }) => `${label} (${kind})`).join(", ");
      return `${release.pluginId} ${release.releaseId} ${state}: ${vaults}`;
    }),
  ].join("\n");
}

const runVault = Effect.fn("plugins.vault.run")(function* (
  configuredBaseDir: Option.Option<string>,
  use: (
    installer: VaultInstaller,
  ) => Effect.Effect<VaultStatus | undefined, ProviderInstallationError>,
) {
  const stateDir = yield* resolveStateDir(configuredBaseDir);
  const result = yield* Effect.flatMap(VaultPluginInstaller.VaultPluginInstaller, use).pipe(
    Effect.provide(VaultPluginInstaller.layer(stateDir)),
    Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })),
  );
  yield* Console.log(formatVaultStatus(result));
  const environment = yield* HostProcess.Environment;
  if (environment.T3CODE_SECRET_PROVIDER_PLUGINS !== undefined) {
    yield* Console.error(
      "T3CODE_SECRET_PROVIDER_PLUGINS is set here. A server started with it ignores the vaults above.",
    );
  }
});

const vaultPluginId = Argument.String("plugin-id").pipe(
  Argument.withDescription("Installed vault plugin ID."),
);

const vaultInstall = Command.make("install", {
  source: Argument.String("path-or-url").pipe(
    Argument.withDescription("Packed vault directory, or the HTTPS address of its lock.json."),
  ),
  lockSha256: lockSha256Flag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Add or update one vault from a trusted publisher and enable it. Keep other vaults. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ source, lockSha256, baseDir }) =>
    runVault(baseDir, (installer) => installer.install(source, lockSha256)),
  ),
);

const vaultStatus = Command.make("status", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Check the files of the installed vaults and show their state."),
  Command.withHandler(({ baseDir }) => runVault(baseDir, (installer) => installer.status())),
);

const vaultEnable = Command.make("enable", { pluginId: vaultPluginId, baseDir: baseDirFlag }).pipe(
  Command.withDescription("Enable one installed vault. Restart T3 Code to apply."),
  Command.withHandler(({ pluginId, baseDir }) =>
    runVault(baseDir, (installer) => installer.setEnabled(pluginId, true)),
  ),
);

const vaultDisable = Command.make("disable", {
  pluginId: vaultPluginId,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Disable one installed vault and keep its settings and references. Restart T3 Code to apply.",
  ),
  Command.withHandler(({ pluginId, baseDir }) =>
    runVault(baseDir, (installer) => installer.setEnabled(pluginId, false)),
  ),
);

const vaultRollback = Command.make("rollback", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Restore the previous vault selection. Restart T3 Code to apply."),
  Command.withHandler(({ baseDir }) => runVault(baseDir, (installer) => installer.rollback())),
);

const vault = Command.make("vault").pipe(
  Command.withDescription("Install and manage vaults that supply secrets to this server."),
  Command.withSubcommands([vaultInstall, vaultStatus, vaultEnable, vaultDisable, vaultRollback]),
);

const causeMessages = (cause: unknown): string[] =>
  cause instanceof Error ? [cause.message, ...causeMessages(cause.cause)] : [];

const quoteArgument = (value: string, platform: NodeJS.Platform) => {
  if (platform === "win32") return /^[\w:.\\/-]+$/.test(value) ? value : `"${value}"`;
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
};

const installCommands = {
  provider: ["t3 plugins install", "--keep-remotes --lock-sha256"],
  feature: ["t3 plugins feature add", "--lock-sha256"],
  companion: ["t3 plugins feature enable", "--manifest-sha256"],
  vault: ["t3 plugins vault install", "--lock-sha256"],
} as const;

const pack = Command.make("pack", {
  build: Argument.String("build-directory").pipe(
    Argument.withDescription(
      "Built plugin with provider.json, feature.json or vault.json beside its files.",
    ),
  ),
  output: Argument.String("new-output-directory").pipe(
    Argument.withDescription("New package directory in an existing parent directory."),
  ),
}).pipe(
  Command.withDescription(
    [
      "Package a built plugin and print the command that installs it.",
      "The build directory holds node/ and web/ Module Federation output and one release file: provider.json for a provider, or feature.json for a feature. A vault has only node/ and vault.json.",
      'For a feature with a build for each platform, feature.json is {"variants": [{"platform", "architecture", "libc", "files", "release"}]}. "files" names the subdirectory with that platform\'s node/, web/ and resources/. Only Linux needs "libc".',
    ].join("\n\n"),
  ),
  Command.withHandler(({ build, output }) =>
    Effect.gen(function* () {
      const packed = yield* packPluginBuild(build, output).pipe(
        Effect.mapError(
          (cause) =>
            new CliError.UserError({
              cause,
              userMessage: [...new Set(causeMessages(cause))].join("\n"),
            }),
        ),
      );
      const [command, pin] = installCommands[packed.kind];
      const directory = quoteArgument(packed.output, yield* HostProcess.Platform);
      yield* Console.log(
        [
          `Packed ${packed.pluginId} ${packed.releaseId} in ${packed.output}`,
          `SHA-256 ${packed.sha256}`,
          "",
          "Install it:",
          `${command} ${directory} ${pin} ${packed.sha256}`,
        ].join("\n"),
      );
    }),
  ),
);

export const pluginsCommand = Command.make("plugins").pipe(
  Command.withDescription(description),
  Command.withSubcommands([
    ...pluginCatalogCommands,
    add,
    install,
    status,
    enable,
    disable,
    rollback,
    feature,
    vault,
    pack,
  ]),
);

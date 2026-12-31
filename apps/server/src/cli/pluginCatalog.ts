import type {
  PluginCatalog as Catalog,
  PluginRegistryPreview,
} from "@t3tools/contracts/pluginCatalog";
import type { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Prompt from "effect/cli/Prompt";
import * as CliError from "effect/cli/CliError";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as FeaturePluginInstaller from "../plugins/FeaturePluginInstaller.ts";
import * as PluginCatalog from "../plugins/PluginCatalog.ts";
import { ProviderAccountMode } from "../plugins/providerAccounts.ts";
import * as ProviderPluginInstaller from "../plugins/ProviderPluginInstaller.ts";
import { allowAccountsFlag, baseDirFlag } from "./serverFlags.ts";

type Service = PluginCatalog.PluginCatalog["Service"];

const userError = (userMessage: string, cause?: unknown) =>
  new CliError.UserError({ cause, userMessage });

export const resolveStateDir = Effect.fn("plugins.resolveStateDir")(function* (
  configuredBaseDir: Option.Option<string>,
) {
  const envHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  const baseDir = yield* resolveBaseDir(
    Option.getOrUndefined(Option.orElse(configuredBaseDir, () => envHome)),
  );
  const { stateDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  return stateDir;
});

export const withCatalog = Effect.fn("plugins.withCatalog")(function* <A, E, R>(
  configuredBaseDir: Option.Option<string>,
  use: (catalog: Service) => Effect.Effect<A, E | ProviderInstallationError, R>,
) {
  const stateDir = yield* resolveStateDir(configuredBaseDir);
  return yield* Effect.flatMap(PluginCatalog.PluginCatalog, use).pipe(
    Effect.provide(
      PluginCatalog.layer(stateDir).pipe(
        Layer.provideMerge(
          Layer.merge(
            ProviderPluginInstaller.layer(stateDir),
            FeaturePluginInstaller.layer(stateDir),
          ),
        ),
      ),
    ),
    Effect.mapError((cause) =>
      cause instanceof Error ? userError(cause.message, cause) : userError("Failed.", cause),
    ),
  );
});

// Registry text is untrusted, so it must not reach the terminal as control sequences.
const plain = (value: string) => value.replace(/\p{Cc}/gu, " ");

const formatRegistries = ({ registries }: Catalog) =>
  registries
    .map(({ id, name, url, official, enabled, readOnly, problem }) =>
      [
        `${id}  ${plain(name)}`,
        ...(official ? ["official"] : []),
        ...(readOnly ? ["set by this server"] : []),
        ...(enabled ? [] : ["off"]),
        ...(url ? [url] : []),
        ...(problem === undefined ? [] : [`problem: ${plain(problem)}`]),
      ].join("  "),
    )
    .join("\n");

const formatPlugins = ({ plugins, registries }: Catalog) => {
  if (plugins.length === 0) return "No plugins.";
  return plugins
    .map(({ pluginId, title, registryId, installed, available, update, accountRequest }) => {
      const source =
        registries.find(({ id }) => id === registryId)?.name ??
        (installed?.source?.type === "registry"
          ? `${installed.source.name} (no longer updated)`
          : installed?.source?.type === "url"
            ? installed.source.url
            : "installed by hand");
      return [
        `${pluginId}  ${plain(title)}`,
        installed
          ? `${installed.releaseId} ${installed.unavailable === undefined ? (installed.enabled ? "enabled" : "disabled") : `unavailable (${plain(installed.unavailable)})`}`
          : "not installed",
        ...(accountRequest ? ["waits until you allow it to use your accounts"] : []),
        ...(update === "available" ? [`update: ${available?.releaseId}`] : []),
        ...(update === "digest-changed"
          ? ["warning: the registry changed the files of this release"]
          : []),
        ...(available?.problem === undefined || available.digest === installed?.digest
          ? []
          : [
              installed
                ? `${plain(available.releaseId)} ${plain(available.problem)}`
                : plain(available.problem),
            ]),
        `from ${plain(source)}`,
      ].join("  ");
    })
    .join("\n");
};

const formatPreview = ({ name, url, plugins }: PluginRegistryPreview) =>
  [
    `${plain(name)}  ${url}`,
    ...plugins.map(({ pluginId, title }) => `  ${pluginId}  ${plain(title)}`),
    "",
    "T3 Code does not review plugins from this registry. A plugin runs its publisher's code on this computer.",
  ].join("\n");

const restart = "Restart T3 Code to apply the change.";
const pluginId = Argument.String("plugin-id").pipe(
  Argument.withDescription("Plugin ID, such as t3/follow."),
);

const list = Command.make("list", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("List installed plugins and the plugins your registries offer."),
  Command.withHandler(({ baseDir }) =>
    withCatalog(baseDir, (catalog) =>
      Effect.gen(function* () {
        const result = yield* catalog.list();
        yield* Console.log(formatPlugins(result));
        for (const { name, problem } of result.registries) {
          if (problem !== undefined) {
            yield* Console.error(`Cannot read ${plain(name)}. ${plain(problem)}`);
          }
        }
      }),
    ),
  ),
);

const get = Command.make("get", {
  pluginId,
  registry: Flag.String("registry").pipe(
    Flag.optional,
    Flag.withDescription("Registry ID or address, when more than one lists the plugin."),
  ),
  allowAccounts: allowAccountsFlag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Install a plugin from a registry, or update it."),
  Command.withHandler(({ pluginId, registry, allowAccounts, baseDir }) =>
    withCatalog(baseDir, (catalog) =>
      Effect.gen(function* () {
        const { plugins, registries } = yield* catalog.list();
        const wanted = Option.getOrUndefined(registry);
        const rows = plugins.filter(
          (row) =>
            row.pluginId === pluginId &&
            row.available !== undefined &&
            (wanted === undefined ||
              row.registryId === wanted ||
              registries.some(({ id, url }) => id === row.registryId && url === wanted)),
        );
        const installed = rows.find((row) => row.installed !== undefined);
        const [row, other] = installed ? [installed] : rows;
        if (other) {
          return yield* userError(
            `More than one registry lists ${pluginId}. Choose one with --registry: ${rows.map(({ registryId }) => registryId).join(", ")}.`,
          );
        }
        if (row?.registryId === undefined) {
          return yield* userError(
            `No registry lists ${pluginId}. Run t3 plugins list to see what is available.`,
          );
        }
        if (row.installed && row.update === "none" && !allowAccounts) {
          return yield* Console.log(`${pluginId} ${row.installed.releaseId} is up to date.`);
        }
        if (row.update === "digest-changed") {
          yield* Console.error(
            "The registry changed the files of the release you have installed. Installing them now.",
          );
        }
        const { registryId } = row;
        const { notice } = yield* catalog
          .change({ action: "install", registryId, pluginId })
          .pipe(Effect.provideService(ProviderAccountMode, allowAccounts ? "allow" : "refuse"));
        yield* Console.log(`Installed ${pluginId} ${row.available?.releaseId}. ${restart}`);
        if (notice) yield* Console.log(notice);
      }),
    ),
  ),
);

const uninstall = Command.make("uninstall", { pluginId, baseDir: baseDirFlag }).pipe(
  Command.withDescription(
    "Remove an installed plugin and its files. Rollback cannot restore it. Its saved data stays.",
  ),
  Command.withHandler(({ pluginId, baseDir }) =>
    withCatalog(baseDir, (catalog) =>
      Effect.gen(function* () {
        const { notice } = yield* catalog.change({ action: "uninstall", pluginId });
        yield* Console.log(`Removed ${pluginId}. ${restart}`);
        if (notice) yield* Console.log(notice);
      }),
    ),
  ),
);

const registryAdd = Command.make("add", {
  url: Argument.String("url").pipe(Argument.withDescription("Address of a registry.json.")),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDefault(false),
    Flag.withDescription("Add the registry without asking."),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Add a plugin registry. This does not install any plugin."),
  Command.withHandler(({ url, yes, baseDir }) =>
    withCatalog(baseDir, (catalog) =>
      Effect.gen(function* () {
        const { preview } = yield* catalog.change({ action: "previewRegistry", url });
        if (preview) yield* Console.log(formatPreview(preview));
        if (!yes) {
          if (!(process.stdin.isTTY && process.stdout.isTTY)) {
            return yield* userError(
              "Not a terminal, so nothing was added. Rerun with --yes to confirm from a script.",
            );
          }
          const confirmed = yield* Prompt.run(
            Prompt.Confirm({ message: "Add this registry?", initial: false }),
          ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
          if (!confirmed) return yield* Console.log("Nothing was added.");
        }
        yield* Console.log(formatRegistries(yield* catalog.change({ action: "addRegistry", url })));
      }),
    ),
  ),
);

const registryList = Command.make("list", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("List plugin registries."),
  Command.withHandler(({ baseDir }) =>
    withCatalog(baseDir, (catalog) =>
      Effect.flatMap(catalog.list(), (result) => Console.log(formatRegistries(result))),
    ),
  ),
);

const registryTarget = {
  registry: Argument.String("id-or-url").pipe(
    Argument.withDescription("Registry ID from t3 plugins registry list, or its address."),
  ),
  baseDir: baseDirFlag,
};
const changeRegistry = (
  { registry, baseDir }: { readonly registry: string; readonly baseDir: Option.Option<string> },
  input: (
    id: string,
  ) =>
    | { readonly action: "removeRegistry"; readonly id: string }
    | { readonly action: "setRegistryEnabled"; readonly id: string; readonly enabled: boolean },
) =>
  withCatalog(baseDir, (catalog) =>
    Effect.gen(function* () {
      const { registries } = yield* catalog.list();
      const id = registries.find(({ id, url }) => id === registry || url === registry)?.id;
      yield* Console.log(formatRegistries(yield* catalog.change(input(id ?? registry))));
    }),
  );

const registryRemove = Command.make("remove", registryTarget).pipe(
  Command.withDescription("Remove a registry. Its installed plugins keep working without updates."),
  Command.withHandler((target) =>
    changeRegistry(target, (id) => ({ action: "removeRegistry", id })),
  ),
);
const registryEnable = Command.make("enable", registryTarget).pipe(
  Command.withDescription("Turn a registry on."),
  Command.withHandler((target) =>
    changeRegistry(target, (id) => ({ action: "setRegistryEnabled", id, enabled: true })),
  ),
);
const registryDisable = Command.make("disable", registryTarget).pipe(
  Command.withDescription("Turn a registry off. Its installed plugins keep working."),
  Command.withHandler((target) =>
    changeRegistry(target, (id) => ({ action: "setRegistryEnabled", id, enabled: false })),
  ),
);

const registry = Command.make("registry").pipe(
  Command.withDescription("Manage the registries that offer plugins."),
  Command.withSubcommands([
    registryAdd,
    registryList,
    registryRemove,
    registryEnable,
    registryDisable,
  ]),
);

/** Subcommands of `t3 plugins`. */
export const pluginCatalogCommands = [list, get, uninstall, registry] as const;
